-- Venue-local weekly prizes. Independent of loyalty stamps, XP and play coupons.
-- Istanbul Monday 00:00 is the boundary. Owner edits always start NEXT week.
create table public.venue_weekly_prize_settings (
 venue_id uuid not null references public.venues(id) on delete restrict,
 effective_week date not null check(extract(isodow from effective_week)=1),
 enabled boolean not null,
 prize_kind text not null check(prize_kind in ('discount','product')),
 discount_percent integer,
 description text not null check(length(btrim(description)) between 1 and 300),
 updated_by uuid not null references public.venue_members(id) on delete restrict,
 updated_at timestamptz not null default clock_timestamp(),
 primary key(venue_id,effective_week),
 check((prize_kind='discount' and discount_percent between 1 and 100 and discount_percent is not null)
    or (prize_kind='product' and discount_percent is null))
);
create table public.weekly_competitions (
 venue_id uuid not null references public.venues(id) on delete restrict,
 week_start date not null check(extract(isodow from week_start)=1),
 ends_at timestamptz not null,
 enabled boolean not null, prize_kind text, discount_percent integer, description text,
 closed_at timestamptz,
 winner_player_account_id uuid references public.player_accounts(id) on delete restrict,
 winner_guest_id uuid, winner_points integer, winner_best_points integer, winner_first_contribution_at timestamptz,
 primary key(venue_id,week_start),
 check(ends_at=((week_start+7)::timestamp at time zone 'Europe/Istanbul')),
 check(not enabled or (prize_kind in ('discount','product') and length(btrim(description)) between 1 and 300)),
 check((winner_player_account_id is null and winner_guest_id is null and winner_points is null)
    or (closed_at is not null and winner_player_account_id is not null and winner_guest_id is not null and winner_points>0))
);
create table public.weekly_prizes (
 id uuid primary key default gen_random_uuid(),
 venue_id uuid not null, week_start date not null,
 player_account_id uuid not null references public.player_accounts(id) on delete restrict,
 prize_kind text not null check(prize_kind in ('discount','product')),
 discount_percent integer, description text not null,
 league_points integer not null check(league_points>0), earned_at timestamptz not null default clock_timestamp(),
 unique(venue_id,week_start), unique(id,venue_id),
 foreign key(venue_id,week_start) references public.weekly_competitions(venue_id,week_start) on delete restrict,
 check((prize_kind='discount' and discount_percent between 1 and 100 and discount_percent is not null)
    or (prize_kind='product' and discount_percent is null))
);
create index weekly_prizes_player_idx on public.weekly_prizes(player_account_id,venue_id,earned_at desc);
create table public.weekly_prize_codes (
 code_hash text primary key check(code_hash ~ '^[0-9a-f]{64}$'),
 prize_id uuid not null references public.weekly_prizes(id) on delete restrict,
 guest_id uuid not null references public.guest_sessions(id) on delete restrict,
 player_session_id uuid references public.player_auth_sessions(id) on delete restrict,
 created_at timestamptz not null default clock_timestamp(), expires_at timestamptz not null,
 invalidated_at timestamptz,
 check(expires_at=created_at+interval '3 minutes')
);
create index weekly_prize_codes_prize_idx on public.weekly_prize_codes(prize_id,created_at desc);
create table public.weekly_prize_redemptions (
 id uuid primary key default gen_random_uuid(),
 prize_id uuid not null unique,
 venue_id uuid not null,
 member_id uuid not null references public.venue_members(id) on delete restrict,
 actor_user_id uuid not null references auth.users(id) on delete restrict,
 code_hash text not null unique references public.weekly_prize_codes(code_hash) on delete restrict,
 idempotency_key uuid not null,
 redeemed_at timestamptz not null default clock_timestamp(),
 foreign key(prize_id,venue_id) references public.weekly_prizes(id,venue_id) on delete restrict,
 unique(venue_id,idempotency_key)
);

-- No browser or service-key table access; all access uses constrained RPCs.
do $$ declare t text; begin
 foreach t in array array['venue_weekly_prize_settings','weekly_competitions','weekly_prizes','weekly_prize_codes','weekly_prize_redemptions'] loop
  execute format('alter table public.%I enable row level security',t);
  execute format('revoke all on public.%I from public,anon,authenticated,service_role',t);
 end loop;
end $$;
create function public.reject_weekly_prize_mutation() returns trigger
language plpgsql set search_path='' as $$ begin raise exception 'weekly-immutable'; end $$;
create trigger weekly_prizes_immutable before update or delete or truncate on public.weekly_prizes
for each statement execute function public.reject_weekly_prize_mutation();
create trigger weekly_redemptions_immutable before update or delete or truncate on public.weekly_prize_redemptions
for each statement execute function public.reject_weekly_prize_mutation();
create function public.guard_weekly_competition() returns trigger language plpgsql set search_path='' as $$
begin
 if tg_op<>'UPDATE' then raise exception 'weekly-immutable'; end if;
 if old.closed_at is not null or (to_jsonb(new)-array['closed_at','winner_player_account_id','winner_guest_id','winner_points','winner_best_points','winner_first_contribution_at'])
   is distinct from (to_jsonb(old)-array['closed_at','winner_player_account_id','winner_guest_id','winner_points','winner_best_points','winner_first_contribution_at'])
   or new.closed_at is null then raise exception 'weekly-immutable'; end if;
 return new;
end $$;
create trigger weekly_competitions_immutable before update or delete on public.weekly_competitions
for each row execute function public.guard_weekly_competition();
create trigger weekly_competitions_no_truncate before truncate on public.weekly_competitions
for each statement execute function public.reject_weekly_prize_mutation();

create function public.ensure_weekly_competition(p_venue uuid,p_week date) returns void
language plpgsql security definer set search_path='' as $$
declare s public.venue_weekly_prize_settings;
begin
 perform pg_advisory_xact_lock(hashtextextended('weekly:'||p_venue::text,0));
 if p_week is null or extract(isodow from p_week)<>1 then raise exception 'weekly-invalid-request'; end if;
 if exists(select 1 from public.weekly_competitions where venue_id=p_venue and week_start=p_week) then return; end if;
 select * into s from public.venue_weekly_prize_settings where venue_id=p_venue and effective_week<=p_week order by effective_week desc limit 1;
 insert into public.weekly_competitions(venue_id,week_start,ends_at,enabled,prize_kind,discount_percent,description)
 values(p_venue,p_week,((p_week+7)::timestamp at time zone 'Europe/Istanbul'),coalesce(s.enabled,false),s.prize_kind,s.discount_percent,s.description);
end $$;

-- Use the same stable-account tie-break as the visible weekly leaderboard.
create or replace function public.get_reward_eligible_weekly_league_winner(p_venue_id uuid,p_week_start date default null)
returns table(venue_id uuid,week_start date,winner_guest_id uuid,final_league_points integer,best_game_points integer,first_contribution_at timestamptz)
language sql stable security definer set search_path='' as $$
 with w as (select coalesce(p_week_start,date_trunc('week',timezone('Europe/Istanbul',now()))::date) as d),
 frozen as (select c.* from public.weekly_competitions c,w where c.venue_id=p_venue_id and c.week_start=w.d and c.closed_at is not null)
 select p_venue_id,f.week_start,f.winner_guest_id,f.winner_points,f.winner_best_points,f.winner_first_contribution_at from frozen f where f.winner_player_account_id is not null
 union all
 (select p_venue_id,w.d,l.guest_id,l.total_league_points,l.best_game_points,l.first_contribution_at
  from w cross join lateral public.calculate_reward_eligible_weekly_league(p_venue_id,w.d) l
  where not exists(select 1 from frozen)
  order by l.total_league_points desc,l.best_game_points desc,l.first_contribution_at asc,l.player_key asc limit 1);
$$;

create function public.close_weekly_competition(p_venue uuid,p_week date) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.weekly_competitions; w record; r uuid;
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
 if c.enabled and w.player_key is not null then
  insert into public.weekly_prizes(venue_id,week_start,player_account_id,prize_kind,discount_percent,description,league_points)
  values(p_venue,p_week,w.player_key,c.prize_kind,c.discount_percent,c.description,w.total_league_points) returning id into r;
 end if;
 return jsonb_build_object('ok',true,'duplicate',false,'prizeId',r);
end $$;

-- Serialize qualifying INSERTs with closure. Never accept a late backdated
-- result, including a transaction started before midnight but released after.
-- Recovery may still revoke eligibility on historical results; closed winners
-- and earned prize snapshots cannot be rewritten by that operation.
create function public.guard_weekly_result_insert() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.eligible_for_league and new.reward_eligible and new.trust_level='server_authoritative' then
  perform pg_advisory_xact_lock(hashtextextended('weekly:'||new.venue_id::text,0));
  if new.week_start<>date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date
    or exists(select 1 from public.weekly_competitions where venue_id=new.venue_id and week_start=new.week_start and closed_at is not null)
   then raise exception 'weekly-week-closed'; end if;
 end if;
 return new;
end $$;
-- Alphabetical trigger order runs this AFTER the existing trust-config trigger.
create trigger zz_weekly_result_insert before insert on public.game_results
for each row execute function public.guard_weekly_result_insert();

create function public.close_due_weekly_competitions() returns integer
language plpgsql security definer set search_path='' as $$
declare x record; n integer:=0; current_week date:=date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date;
begin
 -- Includes weeks without page visits. Earliest scheduled terms persist until
 -- superseded. Only past weeks close; unique keys make concurrent jobs safe.
 for x in select s.venue_id,d::date as week_start from
  (select venue_id,min(effective_week) as first_week from public.venue_weekly_prize_settings group by venue_id) s
  cross join lateral generate_series(s.first_week::timestamp,(current_week-7)::timestamp,interval '7 days') d
  where not exists(select 1 from public.weekly_competitions c where c.venue_id=s.venue_id and c.week_start=d::date and c.closed_at is not null)
  order by s.venue_id,d limit 250
 loop perform public.close_weekly_competition(x.venue_id,x.week_start); n:=n+1; end loop;
 return n;
end $$;

create function public.weekly_owner_context(p_member uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare v uuid; package_value text;
begin
 select vm.venue_id into v from public.venue_members vm join public.venues venue on venue.id=vm.venue_id
  where vm.id=p_member and vm.user_id=auth.uid() and vm.role='owner' and venue.is_active for share of vm,venue;
 if v is null then raise exception 'weekly-owner-required'; end if;
 select package into package_value from public.venue_module_settings where venue_id=v for share;
 if not found then raise exception 'module-settings-unavailable'; end if;
 if package_value<>'games' then raise exception 'weekly-games-required'; end if;
 return v;
end $$;

create function public.weekly_guest_context(p_guest uuid,p_player_session uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare v uuid; a uuid; u uuid; package_value text;
begin
 perform pg_advisory_xact_lock(hashtextextended(p_guest::text,0));
 perform 1 from public.guest_sessions where id=p_guest for update;
 if not found then raise exception 'weekly-session-required'; end if;
 select player_account_id into a from public.player_account_guests where guest_id=p_guest for share;
 select vt.venue_id into v from public.guest_table_sessions s join public.venue_tables vt on vt.id=s.venue_table_id
  join public.venues venue on venue.id=vt.venue_id
  where s.guest_id=p_guest and s.status='active' and s.last_seen_at>clock_timestamp()-interval '2 minutes'
   and vt.is_active and venue.is_active for share of s,vt,venue;
 if a is null or v is null then raise exception 'weekly-session-required'; end if;
 select auth_user_id into u from public.player_accounts where id=a for share;
 if u is not null then
  perform 1 from public.player_auth_sessions where id=p_player_session and player_account_id=a and revoked_at is null and expires_at>clock_timestamp() for share;
  if not found then raise exception 'weekly-player-auth-required'; end if;
 end if;
 select package into package_value from public.venue_module_settings where venue_id=v for share;
 if not found then raise exception 'module-settings-unavailable'; end if;
 if package_value<>'games' then raise exception 'weekly-games-required'; end if;
 -- A contended lock can outlast the freshness window; recheck wall time.
 perform 1 from public.guest_table_sessions s join public.venue_tables vt on vt.id=s.venue_table_id
 where s.guest_id=p_guest and s.status='active' and vt.venue_id=v and s.last_seen_at>clock_timestamp()-interval '2 minutes';
 if not found then raise exception 'weekly-session-required'; end if;
 return v;
end $$;

create function public.weekly_competition_status(p_venue uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d date:=date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date; c public.weekly_competitions;
begin
 perform pg_advisory_xact_lock(hashtextextended('weekly:'||p_venue::text,0));
 d:=date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date;
 perform public.ensure_weekly_competition(p_venue,d);
 select * into c from public.weekly_competitions where venue_id=p_venue and week_start=d;
 return jsonb_build_object('weekStart',c.week_start,'endsAt',c.ends_at,'enabled',c.enabled,
   'prizeKind',c.prize_kind,'discountPercent',c.discount_percent,'description',c.description);
end $$;
create function public.read_owner_weekly_prizes(p_member uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; d date; current_status jsonb; s public.venue_weekly_prize_settings;
begin
 v:=public.weekly_owner_context(p_member);
 current_status:=public.weekly_competition_status(v);
 d:=(current_status->>'weekStart')::date+7;
 select * into s from public.venue_weekly_prize_settings where venue_id=v and effective_week<=d order by effective_week desc limit 1;
 return jsonb_build_object('ok',true,'current',current_status,'next',jsonb_build_object('weekStart',d,
  'enabled',coalesce(s.enabled,false),'prizeKind',coalesce(s.prize_kind,'product'),'discountPercent',s.discount_percent,'description',coalesce(s.description,'')));
end $$;
create function public.save_owner_weekly_prizes(p_member uuid,p_enabled boolean,p_kind text,p_discount integer,p_description text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; d date;
begin
 v:=public.weekly_owner_context(p_member);
 perform pg_advisory_xact_lock(hashtextextended('weekly:'||v::text,0));
 d:=date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date+7;
 if p_enabled is null or p_kind is null or p_kind not in ('discount','product') or p_description is null
  or length(btrim(p_description)) not between 1 and 300
  or (p_kind='discount' and (p_discount is null or p_discount not between 1 and 100))
  or (p_kind='product' and p_discount is not null) then raise exception 'weekly-invalid-request'; end if;
 insert into public.venue_weekly_prize_settings(venue_id,effective_week,enabled,prize_kind,discount_percent,description,updated_by)
 values(v,d,p_enabled,p_kind,p_discount,btrim(p_description),p_member)
 on conflict(venue_id,effective_week) do update set enabled=excluded.enabled,prize_kind=excluded.prize_kind,
  discount_percent=excluded.discount_percent,description=excluded.description,updated_by=excluded.updated_by,updated_at=clock_timestamp();
 return public.read_owner_weekly_prizes(p_member);
end $$;
create function public.read_guest_weekly_prizes(p_guest uuid,p_player_session uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; a uuid; c jsonb; prizes jsonb;
begin
 v:=public.weekly_guest_context(p_guest,p_player_session);
 select player_account_id into a from public.player_account_guests where guest_id=p_guest;
 c:=public.weekly_competition_status(v);
 select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'weekStart',p.week_start,'prizeKind',p.prize_kind,
  'discountPercent',p.discount_percent,'description',p.description,'redeemed',r.id is not null) order by p.earned_at desc),'[]'::jsonb)
 into prizes from public.weekly_prizes p left join public.weekly_prize_redemptions r on r.prize_id=p.id
 where p.venue_id=v and p.player_account_id=a;
 return jsonb_build_object('ok',true,'current',c,'prizes',prizes);
end $$;
create function public.issue_weekly_prize_code(p_guest uuid,p_player_session uuid,p_prize uuid,p_hash text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; a uuid; t timestamptz;
begin
 v:=public.weekly_guest_context(p_guest,p_player_session);
 select player_account_id into a from public.player_account_guests where guest_id=p_guest;
 if p_hash is null or p_hash!~'^[0-9a-f]{64}$' then raise exception 'weekly-invalid-code'; end if;
 perform 1 from public.weekly_prizes where id=p_prize and venue_id=v and player_account_id=a for update;
 if not found then raise exception 'weekly-prize-not-found'; end if;
 if exists(select 1 from public.weekly_prize_redemptions where prize_id=p_prize) then raise exception 'weekly-prize-used'; end if;
 if exists(select 1 from public.weekly_prize_codes where prize_id=p_prize and created_at>clock_timestamp()-interval '10 seconds') then raise exception 'weekly-code-throttled'; end if;
 t:=clock_timestamp();
 update public.weekly_prize_codes set invalidated_at=t where prize_id=p_prize and invalidated_at is null;
 insert into public.weekly_prize_codes(code_hash,prize_id,guest_id,player_session_id,created_at,expires_at)
 values(p_hash,p_prize,p_guest,p_player_session,t,t+interval '3 minutes');
 return jsonb_build_object('ok',true,'expiresAt',t+interval '3 minutes');
end $$;
create function public.preview_weekly_prize_code(p_member uuid,p_hash text) returns jsonb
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
 if exists(select 1 from public.weekly_prize_redemptions where prize_id=p.id) then raise exception 'weekly-prize-used'; end if;
 return jsonb_build_object('ok',true,'prizeId',p.id,'description',p.description,'prizeKind',p.prize_kind,
  'discountPercent',p.discount_percent,'weekStart',p.week_start,'expiresAt',c.expires_at);
end $$;
create function public.redeem_weekly_prize_code(p_member uuid,p_hash text,p_key uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v uuid; result jsonb; r public.weekly_prize_redemptions; p uuid;
begin
 v:=public.weekly_owner_context(p_member);
 if p_key is null then raise exception 'weekly-invalid-request'; end if;
 -- Serialize exact retries AND distinct keys spending the same prize.
 perform pg_advisory_xact_lock(hashtextextended('weekly-redemption:'||v::text||':'||p_key::text,0));
 select * into r from public.weekly_prize_redemptions where venue_id=v and idempotency_key=p_key;
 if found then
  if r.code_hash<>p_hash or r.actor_user_id<>auth.uid() then raise exception 'weekly-idempotency-conflict'; end if;
  return jsonb_build_object('ok',true,'duplicate',true,'redemptionId',r.id);
 end if;
 result:=public.preview_weekly_prize_code(p_member,p_hash);
 p:=(result->>'prizeId')::uuid;
 insert into public.weekly_prize_redemptions(prize_id,venue_id,member_id,actor_user_id,code_hash,idempotency_key)
 values(p,v,p_member,auth.uid(),p_hash,p_key) returning * into r;
 return jsonb_build_object('ok',true,'duplicate',false,'redemptionId',r.id);
end $$;

-- Every helper/trigger is private. Only narrow owner RPCs and cookie-derived
-- server RPCs are callable; no caller may pick a venue or winner for issuance.
do $$ declare f record; begin
 for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='public' and (p.proname in ('reject_weekly_prize_mutation','guard_weekly_competition','ensure_weekly_competition','close_weekly_competition','guard_weekly_result_insert','close_due_weekly_competitions','weekly_owner_context','weekly_guest_context','weekly_competition_status','read_owner_weekly_prizes','save_owner_weekly_prizes','read_guest_weekly_prizes','issue_weekly_prize_code','preview_weekly_prize_code','redeem_weekly_prize_code')) loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role',f.signature);
 end loop;
end $$;
grant execute on function public.read_owner_weekly_prizes(uuid),public.save_owner_weekly_prizes(uuid,boolean,text,integer,text),public.preview_weekly_prize_code(uuid,text),public.redeem_weekly_prize_code(uuid,text,uuid) to authenticated;
grant execute on function public.read_guest_weekly_prizes(uuid,uuid),public.issue_weekly_prize_code(uuid,uuid,uuid,text) to service_role;
-- Background entry point has no client parameters and issues no arbitrary prize.
grant execute on function public.close_due_weekly_competitions() to service_role;

-- Supabase's supported database scheduler. Plain isolated PostgreSQL can test
-- every application function without this optional platform extension.
do $$ begin
 if exists(select 1 from pg_available_extensions where name='pg_cron') then
  -- CLI login credentials are temporary; the scheduled job must execute as
  -- the persistent database owner, never as a temporary CLI login role.
  set local role postgres;
  create extension if not exists pg_cron with schema pg_catalog;
  grant usage on schema cron to postgres;
  grant all privileges on all tables in schema cron to postgres;
  perform cron.schedule('arada-weekly-league-close','*/5 * * * *','select public.close_due_weekly_competitions();');
 end if;
end $$;
