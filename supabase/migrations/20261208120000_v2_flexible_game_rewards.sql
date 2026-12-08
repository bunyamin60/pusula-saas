-- Reuse the immutable prize and redemption ledgers. Existing rights remain
-- unexpired and retain the general-league scope.
alter table public.weekly_prizes
    add column scope text not null default 'overall' check (scope in ('overall','quiz','blockblast','play')),
    add column campaign_id uuid,
    add column valid_until timestamptz,
    alter column week_start drop not null,
    add check ((scope = 'play') = (week_start is null)),
    add check (scope <> 'play' or campaign_id is not null);
alter table public.weekly_prizes drop constraint weekly_prizes_venue_id_week_start_key;
create unique index weekly_prizes_source_week_idx on public.weekly_prizes(venue_id,scope,week_start) where week_start is not null;
alter table public.weekly_prizes add column play_ordinal integer;
alter table public.weekly_prizes add check ((scope='play' and play_ordinal>0 and play_ordinal is not null) or (scope<>'play' and play_ordinal is null));
create unique index play_prizes_campaign_player_ordinal on public.weekly_prizes(campaign_id,player_account_id,play_ordinal) where scope='play';

create table public.venue_game_reward_campaigns (
    id uuid primary key default gen_random_uuid(),
    venue_id uuid not null references public.venues(id) on delete restrict,
    scope text not null check (scope in ('overall','quiz','blockblast','play')),
    effective_week date,
    enabled boolean not null,
    prize_kind text not null check (prize_kind in ('product','discount')),
    discount_percent integer,
    description text not null check (length(btrim(description)) between 1 and 300),
    target_minutes integer,
    valid_days integer check (valid_days between 1 and 365),
    total_quota integer check (total_quota between 1 and 100000),
    per_player_limit integer check (per_player_limit between 1 and 1000),
    updated_by uuid not null references public.venue_members(id) on delete restrict,
    updated_at timestamptz not null default clock_timestamp(),
    check ((scope='play' and effective_week is null and target_minutes between 1 and 45 and target_minutes is not null)
        or (scope<>'play' and effective_week is not null and extract(isodow from effective_week)=1 and target_minutes is null)),
    check ((prize_kind='product' and discount_percent is null)
        or (prize_kind='discount' and discount_percent between 1 and 100 and discount_percent is not null)),
    unique (venue_id,scope,effective_week),
    unique (id,venue_id,scope)
);
create index game_reward_campaigns_latest_idx on public.venue_game_reward_campaigns(venue_id,scope,updated_at desc,id desc);
alter table public.weekly_prizes add foreign key(campaign_id,venue_id,scope)
    references public.venue_game_reward_campaigns(id,venue_id,scope) on delete restrict;
create index weekly_prizes_campaign_idx on public.weekly_prizes(campaign_id,player_account_id) where campaign_id is not null;

create table public.weekly_game_reward_closures (
    venue_id uuid not null,
    week_start date not null,
    scope text not null check (scope in ('quiz','blockblast')),
    campaign_id uuid not null,
    winner_player_account_id uuid references public.player_accounts(id) on delete restrict,
    closed_at timestamptz not null default clock_timestamp(),
    primary key (venue_id,week_start,scope),
    foreign key (venue_id,week_start) references public.weekly_competitions(venue_id,week_start) on delete restrict,
    foreign key (campaign_id,venue_id,scope) references public.venue_game_reward_campaigns(id,venue_id,scope) on delete restrict
);
create trigger weekly_game_reward_closures_immutable before update or delete or truncate on public.weekly_game_reward_closures
    for each statement execute function public.reject_weekly_prize_mutation();

-- Per-campaign progress is separate from the play seconds required for XP.
create table public.play_reward_progress (
    campaign_id uuid not null references public.venue_game_reward_campaigns(id) on delete restrict,
    player_account_id uuid not null references public.player_accounts(id) on delete restrict,
    seconds integer not null check (seconds between 0 and 2700),
    primary key(campaign_id,player_account_id)
);

do $$ declare table_name text; begin
    foreach table_name in array array['venue_game_reward_campaigns','weekly_game_reward_closures','play_reward_progress'] loop
        execute format('alter table public.%I enable row level security',table_name);
        execute format('revoke all on public.%I from public,anon,authenticated,service_role',table_name);
    end loop;
end $$;

create function public.reward_campaign(p_venue uuid,p_scope text,p_week date)
returns public.venue_game_reward_campaigns language sql stable set search_path='' as $$
    select c.* from public.venue_game_reward_campaigns c
    where c.venue_id=p_venue and c.scope=p_scope and (p_scope='play' or c.effective_week<=p_week)
    order by c.effective_week desc nulls last,c.updated_at desc,c.id desc limit 1;
$$;

create function public.reward_campaign_json(c public.venue_game_reward_campaigns)
returns jsonb language sql stable set search_path='' as $$
    select jsonb_build_object('configured',c.id is not null,'enabled',coalesce(c.enabled,false),'prizeKind',coalesce(c.prize_kind,'product'),
        'discountPercent',c.discount_percent,'description',coalesce(c.description,''),
        'targetMinutes',c.target_minutes,'validDays',c.valid_days,'totalQuota',c.total_quota,'perPlayerLimit',c.per_player_limit);
$$;

create function public.read_owner_game_rewards(p_member uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
    venue uuid := public.weekly_owner_context(p_member);
    week date := date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date;
    general jsonb;
    scopes jsonb;
begin
    general:=public.read_owner_weekly_prizes(p_member);
    select jsonb_object_agg(scope, jsonb_build_object(
        'current', case when scope='overall' then general->'current'
                       else public.reward_campaign_json(public.reward_campaign(venue,scope,week)) end,
        'next', case when scope='overall' and (public.reward_campaign(venue,scope,week+7)).id is null
                     then general->'next'
                     else public.reward_campaign_json(public.reward_campaign(venue,scope,week+7)) end,
        'effectiveWeek',case when scope<>'play' then week+7 end))
    into scopes from unnest(array['play','overall','quiz','blockblast']) scope;
    return jsonb_build_object('ok',true,'campaigns',scopes);
end $$;

create function public.save_owner_game_reward(
    p_member uuid,p_scope text,p_enabled boolean,p_kind text,p_discount integer,p_description text,
    p_target_minutes integer,p_valid_days integer,p_total_quota integer,p_per_player_limit integer
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
    venue uuid := public.weekly_owner_context(p_member);
    effective date;
    current_play public.venue_game_reward_campaigns;
begin
    if p_scope is null or p_scope not in ('play','overall','quiz','blockblast') or p_enabled is null
       or p_kind is null or p_kind not in ('product','discount') or p_description is null
       or length(btrim(p_description)) not between 1 and 300
       or (p_kind='discount' and (p_discount is null or p_discount not between 1 and 100))
       or (p_kind='product' and p_discount is not null)
       or (p_scope='play' and (p_target_minutes is null or p_target_minutes not between 1 and 45))
       or (p_scope<>'play' and p_target_minutes is not null)
       or (p_valid_days is not null and p_valid_days not between 1 and 365)
       or (p_total_quota is not null and p_total_quota not between 1 and 100000)
       or (p_per_player_limit is not null and p_per_player_limit not between 1 and 1000)
    then raise exception 'weekly-invalid-request'; end if;

    if p_scope='play' then
        perform pg_advisory_xact_lock(hashtextextended('play-rewards:'||venue::text,0));
        current_play:=public.reward_campaign(venue,'play',null);
        -- A retry of the same settings cannot start a fresh quota/progress window.
        if current_play.id is not null and
           row(current_play.enabled,current_play.prize_kind,current_play.discount_percent,current_play.description,
               current_play.target_minutes,current_play.valid_days,current_play.total_quota,current_play.per_player_limit)
           is not distinct from row(p_enabled,p_kind,p_discount,btrim(p_description),p_target_minutes,p_valid_days,p_total_quota,coalesce(p_per_player_limit,1))
        then return public.read_owner_game_rewards(p_member); end if;
    else
        perform pg_advisory_xact_lock(hashtextextended('weekly:'||venue::text,0));
        effective:=date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date+7;
    end if;

    if p_scope='overall' then
        perform public.save_owner_weekly_prizes(p_member,p_enabled,p_kind,p_discount,p_description);
    end if;
    insert into public.venue_game_reward_campaigns(
        venue_id,scope,effective_week,enabled,prize_kind,discount_percent,description,target_minutes,
        valid_days,total_quota,per_player_limit,updated_by)
    values (venue,p_scope,effective,p_enabled,p_kind,p_discount,btrim(p_description),p_target_minutes,
        p_valid_days,p_total_quota,case when p_scope='play' then coalesce(p_per_player_limit,1) else p_per_player_limit end,p_member)
    on conflict (venue_id,scope,effective_week) do update set
        enabled=excluded.enabled,prize_kind=excluded.prize_kind,discount_percent=excluded.discount_percent,
        description=excluded.description,valid_days=excluded.valid_days,total_quota=excluded.total_quota,
        per_player_limit=excluded.per_player_limit,updated_by=excluded.updated_by,updated_at=clock_timestamp();
    return public.read_owner_game_rewards(p_member);
end $$;

-- Call under the venue's weekly or play reward advisory lock. Quotas count
-- issued rights, including used and expired ones, for the campaign version.
create function public.reward_campaign_can_issue(c public.venue_game_reward_campaigns,p_player uuid)
returns boolean language sql stable set search_path='' as $$
    select c.id is null or (
        (c.total_quota is null or c.total_quota>(select count(*) from public.weekly_prizes where campaign_id=c.id))
        and (c.per_player_limit is null or c.per_player_limit>(select count(*) from public.weekly_prizes where campaign_id=c.id and player_account_id=p_player))
    );
$$;

create or replace function public.close_weekly_competition(p_venue uuid,p_week date) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.weekly_competitions; w record; r uuid; campaign public.venue_game_reward_campaigns; games_enabled boolean;
begin
 perform public.ensure_weekly_competition(p_venue,p_week);
 select * into c from public.weekly_competitions where venue_id=p_venue and week_start=p_week for update;
 if c.ends_at>clock_timestamp() then raise exception 'weekly-not-ended'; end if;
 if c.closed_at is not null then return jsonb_build_object('ok',true,'duplicate',true); end if;
 select l.* into w from public.calculate_reward_eligible_weekly_league(p_venue,p_week) l
 order by l.total_league_points desc,l.best_game_points desc,l.first_contribution_at asc,l.player_key asc limit 1;
 update public.weekly_competitions set closed_at=clock_timestamp(),winner_player_account_id=w.player_key,
  winner_guest_id=w.guest_id,winner_points=w.total_league_points,winner_best_points=w.best_game_points,
  winner_first_contribution_at=w.first_contribution_at where venue_id=p_venue and week_start=p_week;
 campaign:=public.reward_campaign(p_venue,'overall',p_week);
 perform 1 from public.venue_module_settings m join public.venues v on v.id=m.venue_id
 where m.venue_id=p_venue and m.package='games' and v.is_active for share of m,v;
 games_enabled:=found;
 if c.enabled and w.player_key is not null and games_enabled and public.reward_campaign_can_issue(campaign,w.player_key) then
  insert into public.weekly_prizes(venue_id,week_start,player_account_id,prize_kind,discount_percent,description,league_points,campaign_id,valid_until)
  values(p_venue,p_week,w.player_key,c.prize_kind,c.discount_percent,c.description,w.total_league_points,campaign.id,c.ends_at+make_interval(days=>campaign.valid_days)) returning id into r;
 end if;
 return jsonb_build_object('ok',true,'duplicate',false,'prizeId',r);
end $$;

-- One independent winner per game, using the same score/timing tie-breaks
-- as the existing game leaderboard and the weekly trust boundary.
create function public.close_weekly_game_reward(p_venue uuid,p_week date,p_scope text) returns void
language plpgsql security definer set search_path='' as $$
declare
    campaign public.venue_game_reward_campaigns;
    winner record;
    games_enabled boolean;
    ends_at timestamptz := ((p_week+7)::timestamp at time zone 'Europe/Istanbul');
begin
    if p_scope not in ('quiz','blockblast') or ends_at>clock_timestamp() then
        raise exception 'weekly-invalid-request';
    end if;
    perform public.ensure_weekly_competition(p_venue,p_week);
    if exists(select 1 from public.weekly_game_reward_closures where venue_id=p_venue and week_start=p_week and scope=p_scope) then return; end if;
    campaign:=public.reward_campaign(p_venue,p_scope,p_week);
    if campaign.id is null then return; end if;
    perform 1 from public.venue_module_settings m join public.venues v on v.id=m.venue_id
    where m.venue_id=p_venue and m.package='games' and v.is_active for share of m,v;
    games_enabled:=found;
    select gr.player_account_id,gr.raw_score into winner from public.game_results gr
    where campaign.enabled and games_enabled and gr.venue_id=p_venue and gr.week_start=p_week and gr.game_key=p_scope
      and gr.trust_level='server_authoritative' and gr.reward_eligible and gr.eligible_for_league
    order by gr.raw_score desc,gr.response_time_ms asc nulls last,gr.submitted_at asc,gr.id asc limit 1;
    insert into public.weekly_game_reward_closures(venue_id,week_start,scope,campaign_id,winner_player_account_id)
    values(p_venue,p_week,p_scope,campaign.id,winner.player_account_id);
    if winner.player_account_id is not null and public.reward_campaign_can_issue(campaign,winner.player_account_id) then
        insert into public.weekly_prizes(venue_id,week_start,scope,campaign_id,player_account_id,prize_kind,
            discount_percent,description,league_points,valid_until)
        values(p_venue,p_week,p_scope,campaign.id,winner.player_account_id,campaign.prize_kind,
            campaign.discount_percent,campaign.description,100,ends_at+make_interval(days=>campaign.valid_days));
    end if;
end $$;
create or replace function public.close_due_weekly_competitions() returns integer
language plpgsql security definer set search_path='' as $$
declare x record; n integer:=0; current_week date:=date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date;
begin
 if not pg_try_advisory_xact_lock(hashtextextended('weekly-reward-job',0)) then return 0; end if;
 -- Includes weeks without page visits. Earliest scheduled terms persist until
 -- superseded. Only past weeks close; unique keys make concurrent jobs safe.
 for x in select s.venue_id,d::date as week_start from
  (select venue_id,min(effective_week) as first_week from public.venue_weekly_prize_settings group by venue_id) s
  cross join lateral generate_series(s.first_week::timestamp,(current_week-7)::timestamp,interval '7 days') d
  where not exists(select 1 from public.weekly_competitions c where c.venue_id=s.venue_id and c.week_start=d::date and c.closed_at is not null)
  order by s.venue_id,d limit 250
 loop perform public.close_weekly_competition(x.venue_id,x.week_start); n:=n+1; end loop;

 for x in
    select c.venue_id,c.scope,d::date as week_start
    from (select venue_id,scope,min(effective_week) first_week from public.venue_game_reward_campaigns
          where scope in ('quiz','blockblast') group by venue_id,scope) c
    cross join lateral generate_series(c.first_week::timestamp,(current_week-7)::timestamp,interval '7 days') d
    where not exists(select 1 from public.weekly_game_reward_closures g
        where g.venue_id=c.venue_id and g.scope=c.scope and g.week_start=d::date)
    order by c.venue_id,d,c.scope limit 100
 loop
    perform public.close_weekly_game_reward(x.venue_id,x.week_start,x.scope);
    n:=n+1;
 end loop;
 return n;
end $$;
create or replace function public.read_guest_weekly_prizes(p_guest uuid,p_player_session uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; a uuid; c jsonb; prizes jsonb; game_terms jsonb;
begin
 v:=public.weekly_guest_context(p_guest,p_player_session);
 select player_account_id into a from public.player_account_guests where guest_id=p_guest;
 c:=public.weekly_competition_status(v);
 select jsonb_object_agg(scope,public.reward_campaign_json(public.reward_campaign(v,scope,(c->>'weekStart')::date)))
 into game_terms from unnest(array['quiz','blockblast']) scope;
 select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'weekStart',p.week_start,'prizeKind',p.prize_kind,
  'discountPercent',p.discount_percent,'description',p.description,'redeemed',r.id is not null,'scope',p.scope,'validUntil',p.valid_until,'expired',p.valid_until<=clock_timestamp()) order by p.earned_at desc),'[]'::jsonb)
 into prizes from public.weekly_prizes p left join public.weekly_prize_redemptions r on r.prize_id=p.id
 where p.venue_id=v and p.player_account_id=a;
 return jsonb_build_object('ok',true,'current',c,'prizes',prizes,'games',game_terms);
end $$;
create or replace function public.issue_weekly_prize_code(p_guest uuid,p_player_session uuid,p_prize uuid,p_hash text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; a uuid; t timestamptz; valid_until timestamptz;
begin
 v:=public.weekly_guest_context(p_guest,p_player_session);
 select player_account_id into a from public.player_account_guests where guest_id=p_guest;
 if p_hash is null or p_hash!~'^[0-9a-f]{64}$' then raise exception 'weekly-invalid-code'; end if;
 select p.valid_until into valid_until from public.weekly_prizes p where id=p_prize and venue_id=v and player_account_id=a for update;
 if not found then raise exception 'weekly-prize-not-found'; end if;
 if valid_until<=clock_timestamp() then raise exception 'weekly-prize-expired'; end if;
 if exists(select 1 from public.weekly_prize_redemptions where prize_id=p_prize) then raise exception 'weekly-prize-used'; end if;
 if exists(select 1 from public.weekly_prize_codes where prize_id=p_prize and created_at>clock_timestamp()-interval '10 seconds') then raise exception 'weekly-code-throttled'; end if;
 t:=clock_timestamp();
 update public.weekly_prize_codes set invalidated_at=t where prize_id=p_prize and invalidated_at is null;
 insert into public.weekly_prize_codes(code_hash,prize_id,guest_id,player_session_id,created_at,expires_at)
 values(p_hash,p_prize,p_guest,p_player_session,t,t+interval '3 minutes');
 return jsonb_build_object('ok',true,'expiresAt',t+interval '3 minutes');
end $$;
create or replace function public.preview_weekly_prize_code(p_member uuid,p_hash text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; c public.weekly_prize_codes; p public.weekly_prizes; a uuid;
begin
 v:=public.weekly_owner_context(p_member);
 select code.* into c from public.weekly_prize_codes code join public.weekly_prizes prize on prize.id=code.prize_id
  where code.code_hash=p_hash and prize.venue_id=v;
 if not found or c.invalidated_at is not null or c.expires_at<=clock_timestamp() then raise exception 'weekly-invalid-code'; end if;
 if public.weekly_guest_context(c.guest_id,c.player_session_id)<>v then raise exception 'weekly-invalid-code'; end if;
 select player_account_id into a from public.player_account_guests where guest_id=c.guest_id;
 select * into p from public.weekly_prizes where id=c.prize_id and player_account_id=a for update;
 if not found then raise exception 'weekly-invalid-code'; end if;
 -- Re-read after guest/prize contention, so reissue/logout cannot race preview.
 select * into c from public.weekly_prize_codes where code_hash=p_hash for update;
 if c.invalidated_at is not null or c.expires_at<=clock_timestamp() then raise exception 'weekly-invalid-code'; end if;
 if p.valid_until<=clock_timestamp() then raise exception 'weekly-prize-expired'; end if;
 if exists(select 1 from public.weekly_prize_redemptions where prize_id=p.id) then raise exception 'weekly-prize-used'; end if;
 return jsonb_build_object('ok',true,'prizeId',p.id,'description',p.description,'prizeKind',p.prize_kind,
  'discountPercent',p.discount_percent,'weekStart',p.week_start,'expiresAt',c.expires_at,'scope',p.scope,'validUntil',p.valid_until);
end $$;

create or replace function public.touch_guest_play_session(
    p_guest_id uuid,p_playing boolean default false,p_expected_session_id uuid default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
    venue uuid := public.lock_guest_game_accrual_context(p_guest_id,p_expected_session_id);
    campaign public.venue_game_reward_campaigns;
    base jsonb;
    player uuid;
    prize_id uuid;
    reward jsonb;
    progress_seconds integer;
    credit integer;
    target integer;
    ordinal integer;
begin
    -- Keep the original heartbeat and XP accounting. Only its credited
    -- seconds, never the browser elapsed time, feed the managed reward.
    base:=public.touch_guest_play_session_accrual_internal(p_guest_id,p_playing);
    perform pg_advisory_xact_lock(hashtextextended('play-rewards:'||venue::text,0));
    campaign:=public.reward_campaign(venue,'play',null);
    if campaign.id is null then return base; end if;
    select player_account_id into player from public.player_account_guests where guest_id=p_guest_id for share;
    if player is null then return base; end if;
    perform public.lock_guest_game_accrual_context(p_guest_id,p_expected_session_id);
    target:=campaign.target_minutes*60;
    credit:=coalesce((base->>'credited_seconds')::integer,0);
    -- Keep the existing anonymous logout/recovery boundary for tangible rewards.
    if campaign.enabled and credit>0 and public.reward_campaign_can_issue(campaign,player)
       and not exists(select 1 from public.player_device_logout_rotations r join public.player_accounts a on a.id=player
                      where r.new_guest_id=p_guest_id and a.auth_user_id is null)
    then
        insert into public.play_reward_progress(campaign_id,player_account_id,seconds)
        values(campaign.id,player,least(target,credit))
        on conflict(campaign_id,player_account_id) do update
            set seconds=least(target,public.play_reward_progress.seconds+excluded.seconds)
        returning seconds into progress_seconds;
        if progress_seconds>=target then
            select count(*)::integer+1 into ordinal from public.weekly_prizes
            where campaign_id=campaign.id and player_account_id=player;
            insert into public.weekly_prizes(venue_id,scope,campaign_id,player_account_id,play_ordinal,prize_kind,
                discount_percent,description,league_points,valid_until)
            values(venue,'play',campaign.id,player,ordinal,campaign.prize_kind,campaign.discount_percent,
                campaign.description,1,clock_timestamp()+make_interval(days=>campaign.valid_days))
            returning id into prize_id;
            update public.play_reward_progress set seconds=0 where campaign_id=campaign.id and player_account_id=player;
        end if;
    end if;
    select seconds into progress_seconds from public.play_reward_progress where campaign_id=campaign.id and player_account_id=player;
    select jsonb_build_object('id',p.id,'prizeKind',p.prize_kind,'discountPercent',p.discount_percent,
        'description',p.description,'validUntil',p.valid_until) into reward
    from public.weekly_prizes p where p.venue_id=venue and p.player_account_id=player and p.scope='play'
      and (p.valid_until is null or p.valid_until>clock_timestamp())
      and not exists(select 1 from public.weekly_prize_redemptions r where r.prize_id=p.id)
    order by p.earned_at,p.id limit 1;
    return base||jsonb_build_object('reward_managed',true,'reward_enabled',campaign.enabled,
        'reward_elapsed_seconds',coalesce(progress_seconds,0),'reward_target_seconds',target,'play_prize',reward);
end $$;

revoke all on function public.reward_campaign(uuid,text,date),public.reward_campaign_json(public.venue_game_reward_campaigns),
    public.reward_campaign_can_issue(public.venue_game_reward_campaigns,uuid),public.close_weekly_game_reward(uuid,date,text)
    from public,anon,authenticated,service_role;
revoke all on function public.read_owner_game_rewards(uuid),
    public.save_owner_game_reward(uuid,text,boolean,text,integer,text,integer,integer,integer,integer)
    from public,anon,authenticated,service_role;
grant execute on function public.read_owner_game_rewards(uuid),
    public.save_owner_game_reward(uuid,text,boolean,text,integer,text,integer,integer,integer,integer)
    to authenticated;
