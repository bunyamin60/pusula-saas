-- Block Blast v1: server-random sealed sequence, bounded replay checkpoints,
-- atomic score/XP completion. No historical score is promoted or rewritten.
create table public.blockblast_attempts (
 id uuid primary key default gen_random_uuid(),
 guest_id uuid not null references public.guest_sessions(id) on delete restrict,
 player_account_id uuid not null references public.player_accounts(id) on delete restrict,
 venue_id uuid not null references public.venues(id) on delete restrict,
 guest_table_session_id uuid not null references public.guest_table_sessions(id) on delete restrict,
 request_key uuid not null, rules_version integer not null default 1 check(rules_version=1),
 pieces integer[] not null check(cardinality(pieces)=1203 and 0<=all(pieces) and 38>=all(pieces)),
 issued_count integer not null default 30 check(issued_count between 30 and 1203),
 moves jsonb not null default '[]'::jsonb check(jsonb_typeof(moves)='array' and jsonb_array_length(moves)<=1200),
 revision integer not null default 0 check(revision>=0),
 raw_score integer not null default 0 check(raw_score>=0),
 status text not null default 'active' check(status in ('active','completed','abandoned')),
 verified_at_start boolean not null, eligible_at_start boolean not null,
 started_at timestamptz not null default clock_timestamp(), expires_at timestamptz not null,
 completed_at timestamptz, receipt jsonb,
 unique(guest_id,request_key), check(expires_at>started_at)
);
create unique index blockblast_one_active_account_idx on public.blockblast_attempts(player_account_id) where status='active';
create index blockblast_account_started_idx on public.blockblast_attempts(player_account_id,started_at desc);
alter table public.blockblast_attempts enable row level security;
revoke all on public.blockblast_attempts from public,anon,authenticated,service_role;
alter table public.game_results add column blockblast_attempt_id uuid unique
 references public.blockblast_attempts(id) on delete restrict;

create function public.lock_blockblast_context(p_guest uuid,p_session uuid)
returns public.guest_table_sessions language plpgsql security definer set search_path='' as $$
declare s public.guest_table_sessions; v uuid; pkg text;
begin
 perform pg_advisory_xact_lock(hashtextextended(p_guest::text,0));
 perform 1 from public.guest_sessions where id=p_guest for update;
 if not found then raise exception 'active_session_required'; end if;
 select * into s from public.guest_table_sessions where guest_id=p_guest and status='active' for update;
 if not found or s.id is distinct from p_session then raise exception 'blast-session-changed'; end if;
 select vt.venue_id into v from public.venue_tables vt join public.venues venue on venue.id=vt.venue_id
 where vt.id=s.venue_table_id and vt.is_active and venue.is_active for share of vt,venue;
 if v is null then raise exception 'active_session_required'; end if;
 select package into pkg from public.venue_module_settings where venue_id=v for share;
 if not found then raise exception 'module-settings-unavailable'; end if;
 if pkg<>'games' then raise exception 'module-disabled'; end if;
 if s.last_seen_at<clock_timestamp()-interval '2 minutes' then raise exception 'active_session_required'; end if;
 return s;
end $$;
create function public.read_blockblast_attempt(p_guest uuid,p_session uuid,p_attempt uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.guest_table_sessions; a public.blockblast_attempts; account uuid;
begin
 s:=public.lock_blockblast_context(p_guest,p_session);
 select player_account_id into account from public.player_account_guests where guest_id=p_guest for share;
 select * into a from public.blockblast_attempts where id=p_attempt and guest_id=p_guest;
 if not found then raise exception 'blast-attempt-not-found'; end if;
 if a.player_account_id is distinct from account then raise exception 'blast-player-changed'; end if;
 if a.guest_table_session_id<>s.id then raise exception 'blast-session-changed'; end if;
 if a.venue_id is distinct from (select venue_id from public.venue_tables where id=s.venue_table_id) then raise exception 'blast-session-changed'; end if;
 if a.status='abandoned' then raise exception 'blast-attempt-used'; end if;
 if a.status='active' and a.expires_at<=clock_timestamp() then raise exception 'blast-attempt-expired'; end if;
 return to_jsonb(a);
end $$;
create function public.start_blockblast_attempt(p_guest uuid,p_session uuid,p_request_key uuid,p_pieces integer[])
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.guest_table_sessions; a public.blockblast_attempts; account uuid; v uuid; verified boolean; eligible boolean; t timestamptz;
begin
 s:=public.lock_blockblast_context(p_guest,p_session);
 select player_account_id into account from public.player_account_guests where guest_id=p_guest;
 if account is null then raise exception 'blast-player-changed'; end if;
 -- Serializes seed selection and completions across every guest of the stable account.
 perform 1 from public.player_accounts where id=account for update;
 perform 1 from public.player_account_guests where guest_id=p_guest and player_account_id=account for share;
 if not found then raise exception 'blast-player-changed'; end if;
 select * into a from public.blockblast_attempts where guest_id=p_guest and request_key=p_request_key;
 if found then return public.read_blockblast_attempt(p_guest,p_session,a.id); end if;
 if p_request_key is null or p_pieces is null or cardinality(p_pieces)<>1203
  or array_position(p_pieces,null) is not null or not(0<=all(p_pieces) and 38>=all(p_pieces)) then raise exception 'blast-invalid-history'; end if;
 if exists(select 1 from public.blockblast_attempts where player_account_id=account and started_at>clock_timestamp()-interval '30 seconds') then raise exception 'blast-start-cooldown'; end if;
 select venue_id into v from public.venue_tables where id=s.venue_table_id;
 perform 1 from public.leaderboard_game_configs where game_key='blockblast' and is_active
  and trust_level='server_authoritative' for share;
 if not found then raise exception 'blast-configuration-disabled'; end if;
 t:=clock_timestamp();
 select exists(select 1 from public.guest_venue_verifications where guest_id=p_guest and venue_id=v and expires_at>t) into verified;
 eligible:=verified and not exists(select 1 from public.player_device_logout_rotations r join public.player_accounts pa on pa.id=account
  where r.new_guest_id=p_guest and pa.auth_user_id is null);
 update public.blockblast_attempts set status='abandoned' where player_account_id=account and status='active';
 insert into public.blockblast_attempts(guest_id,player_account_id,venue_id,guest_table_session_id,request_key,pieces,verified_at_start,eligible_at_start,started_at,expires_at)
 values(p_guest,account,v,s.id,p_request_key,p_pieces,verified,eligible,t,t+interval '2 hours') returning * into a;
 return to_jsonb(a);
end $$;
create function public.advance_blockblast_attempt(p_guest uuid,p_session uuid,p_attempt uuid,p_revision integer,p_moves jsonb,p_verified_score integer,p_complete boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.guest_table_sessions; a public.blockblast_attempts; account uuid; n integer; prefix jsonb; v uuid; t timestamptz;
 result_id uuid; xp jsonb; eligible boolean; reason text; cfg public.leaderboard_game_configs; last_result timestamptz;
begin
 s:=public.lock_blockblast_context(p_guest,p_session);
 select player_account_id into account from public.player_account_guests where guest_id=p_guest;
 perform 1 from public.player_accounts where id=account for update;
 perform 1 from public.player_account_guests where guest_id=p_guest and player_account_id=account for share;
 if not found then raise exception 'blast-player-changed'; end if;
 select * into a from public.blockblast_attempts where id=p_attempt and guest_id=p_guest for update;
 if not found then raise exception 'blast-attempt-not-found'; end if;
 if account is distinct from a.player_account_id then raise exception 'blast-player-changed'; end if;
 select venue_id into v from public.venue_tables where id=s.venue_table_id;
 if a.guest_table_session_id<>s.id or a.venue_id<>v then raise exception 'blast-session-changed'; end if;
 if a.status='completed' then
  if not p_complete or p_moves is distinct from a.moves or p_verified_score is distinct from a.raw_score then raise exception 'blast-history-conflict'; end if;
  return to_jsonb(a)||jsonb_build_object('receipt',a.receipt||jsonb_build_object('duplicate',true));
 end if;
 if a.status<>'active' then raise exception 'blast-attempt-used'; end if;
 if a.expires_at<=clock_timestamp() then raise exception 'blast-attempt-expired'; end if;
 if p_revision is distinct from a.revision then raise exception 'blast-history-conflict'; end if;
 if p_moves is null or jsonb_typeof(p_moves)<>'array' or p_verified_score is null or p_verified_score<0 or p_complete is null then raise exception 'blast-invalid-history'; end if;
 n:=jsonb_array_length(p_moves);
 if n<jsonb_array_length(a.moves) or n>1200 or n>a.issued_count then raise exception 'blast-invalid-history'; end if;
 select coalesce(jsonb_agg(value order by ordinal),'[]'::jsonb) into prefix from jsonb_array_elements(p_moves) with ordinality e(value,ordinal) where ordinal<=jsonb_array_length(a.moves);
 if prefix<>a.moves then raise exception 'blast-history-conflict'; end if;
 -- Wall clock after lock waits; client elapsed/timestamps are never inputs.
 t:=clock_timestamp();
 if t-a.started_at<make_interval(secs=>n*0.15) then raise exception 'blast-too-fast'; end if;
 if not p_complete then
  if n<>a.issued_count or n>=1200 then raise exception 'blast-invalid-history'; end if;
  update public.blockblast_attempts set moves=p_moves,raw_score=p_verified_score,issued_count=least(1203,issued_count+30),revision=revision+1
   where id=a.id returning * into a;
  return to_jsonb(a);
 end if;
 if n=0 then raise exception 'blast-invalid-history'; end if;
 select * into cfg from public.leaderboard_game_configs where game_key='blockblast' and is_active and trust_level='server_authoritative' for share;
 if not found then raise exception 'blast-configuration-disabled'; end if;
 if p_verified_score<cfg.min_raw_score or p_verified_score>cfg.max_raw_score then raise exception 'blast-invalid-history'; end if;
 if not a.verified_at_start then
  reason:='venue_verification_required'; -- Practice is playable, never league/XP.
 else
  perform public.lock_guest_game_accrual_context(p_guest,s.id);
  select max(submitted_at) into last_result from public.game_results where player_account_id=account and venue_id=v and game_key='blockblast';
  if last_result+make_interval(secs=>cfg.result_cooldown_seconds)>clock_timestamp() then reason:='cooldown'; end if;
 end if;
 eligible:=a.eligible_at_start and cfg.eligible_for_league and cfg.reward_eligible
  and date_trunc('week',timezone('Europe/Istanbul',a.started_at))=date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()));
 update public.blockblast_attempts set moves=p_moves,raw_score=p_verified_score,status='completed',completed_at=clock_timestamp(),revision=revision+1 where id=a.id returning * into a;
 if reason is null then
  insert into public.game_results(venue_id,guest_id,guest_table_session_id,player_account_id,game_key,category,raw_score,nickname,avatar_url,
   submission_key,week_start,eligible_for_league,reward_eligible,trust_level,response_time_ms,blockblast_attempt_id)
  select v,p_guest,s.id,account,'blockblast','',p_verified_score,coalesce(pa.display_name,'Misafir'),pa.avatar_key,a.id,
   date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date,eligible,eligible,'server_authoritative',
   floor(extract(epoch from(clock_timestamp()-a.started_at))*1000)::bigint,a.id from public.player_accounts pa where pa.id=account returning id into result_id;
 end if;
 if a.verified_at_start then
  -- Existing cap, cooldown, stable-account and atomic GPS/venue triggers apply.
  xp:=public.award_guest_xp_accrual_internal(p_guest,'blockblast',p_verified_score);
 else xp:=jsonb_build_object('ok',true,'granted',0,'accrual_allowed',false); end if;
 update public.blockblast_attempts set receipt=jsonb_build_object('ok',true,'accepted',result_id is not null,'duplicate',false,
  'reason',reason,'resultId',result_id,'rawScore',p_verified_score,'eligibleForLeague',eligible and result_id is not null,'xp',xp)
 where id=a.id returning * into a;
 return to_jsonb(a);
end $$;

-- Even service-key table inserts cannot accidentally promote an arbitrary raw
-- Block Blast score: a completed, matching server-verified attempt is required.
create function public.enforce_blockblast_result_provenance() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.game_key='blockblast' then
  perform 1 from public.blockblast_attempts a where a.id=new.blockblast_attempt_id and a.status='completed'
   and a.guest_id=new.guest_id and a.player_account_id=new.player_account_id and a.venue_id=new.venue_id
   and a.guest_table_session_id=new.guest_table_session_id and a.verified_at_start and a.raw_score=new.raw_score;
  if not found then raise exception 'server_authoritative_submission_required'; end if;
 end if;
 return new;
end $$;
create trigger zy_blockblast_result_provenance before insert on public.game_results for each row execute function public.enforce_blockblast_result_provenance();

create or replace function public.award_guest_xp(p_guest_id uuid,p_activity_name text,p_score integer default null,p_expected_session_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
 if lower(btrim(p_activity_name))='blockblast' then raise exception 'server_authoritative_submission_required'; end if;
 perform public.lock_guest_game_accrual_context(p_guest_id,p_expected_session_id);
 return public.award_guest_xp_accrual_internal(p_guest_id,p_activity_name,p_score);
end $$;

do $$ declare f record; begin
 for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
 and p.proname in ('lock_blockblast_context','read_blockblast_attempt','start_blockblast_attempt','advance_blockblast_attempt','enforce_blockblast_result_provenance') loop
 execute format('revoke all on function %s from public,anon,authenticated,service_role',f.signature);end loop;
end $$;
grant execute on function public.read_blockblast_attempt(uuid,uuid,uuid),public.start_blockblast_attempt(uuid,uuid,uuid,integer[]),public.advance_blockblast_attempt(uuid,uuid,uuid,integer,jsonb,integer,boolean) to service_role;
-- Change future inserts only. Historical game_results keep their original
-- client_reported trust/reward flags; the league filters continue to exclude them.
update public.leaderboard_game_configs set trust_level='server_authoritative',reward_eligible=true,eligible_for_league=true,max_raw_score=2147483647,updated_at=clock_timestamp() where game_key='blockblast';
