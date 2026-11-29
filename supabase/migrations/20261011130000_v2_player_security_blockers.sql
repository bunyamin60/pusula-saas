-- V2-04C.1 follow-up: close recovery farming, make device logout
-- idempotent without requiring a live player session, and keep verified
-- account state consistent when an auth user is deleted.

create table public.player_device_logout_rotations (
    old_guest_id uuid primary key
        references public.guest_sessions(id)
        on delete cascade,
    new_guest_id uuid not null unique
        references public.guest_sessions(id)
        on delete cascade,
    player_account_id uuid not null
        references public.player_accounts(id)
        on delete cascade,
    rotated_at timestamptz not null default now()
);

comment on table public.player_device_logout_rotations is
    'Idempotency record for customer device logout. new_guest_id also marks anonymous contexts whose economy must not merge into an existing verified account.';

create index player_device_logout_rotations_account_idx
    on public.player_device_logout_rotations (player_account_id, rotated_at desc);

alter table public.player_device_logout_rotations enable row level security;
revoke all on table public.player_device_logout_rotations
from public, anon, authenticated;
grant select, insert, update, delete
on table public.player_device_logout_rotations to service_role;

-- A logout-generated guest can still play TABLE/SOLO experiences and appear
-- in entertainment leaderboards. It cannot create a trusted weekly/reward
-- contribution that could later be farmed through account recovery.
create or replace function public.enforce_logout_guest_quiz_eligibility()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    if exists (
        select 1
          from public.player_device_logout_rotations as pdlr
          join public.player_account_guests as pag
            on pag.guest_id = pdlr.new_guest_id
          join public.player_accounts as pa
            on pa.id = pag.player_account_id
         where pdlr.new_guest_id = new.guest_id
           and pa.auth_user_id is null
    ) then
        new.league_eligible_at_start := false;
    end if;
    return new;
end;
$$;

create trigger quiz_attempts_enforce_logout_guest_eligibility
before insert or update of guest_id, league_eligible_at_start
on public.quiz_attempts
for each row
execute function public.enforce_logout_guest_quiz_eligibility();

revoke all on function public.enforce_logout_guest_quiz_eligibility()
from public, anon, authenticated, service_role;

-- Keep the existing server-owned game configuration as the upper bound, then
-- lower eligibility for a logout-generated anonymous context.
create or replace function public.apply_game_result_trust_config()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_config public.leaderboard_game_configs;
begin
    select *
      into v_config
      from public.leaderboard_game_configs as lgc
     where lgc.game_key = new.game_key;

    if v_config.game_key is null then
        raise exception 'Unknown leaderboard game: %', new.game_key;
    end if;

    new.eligible_for_league :=
        v_config.eligible_for_league
        and coalesce(new.eligible_for_league, false);
    new.trust_level := v_config.trust_level;
    new.reward_eligible :=
        v_config.reward_eligible
        and new.eligible_for_league
        and coalesce(new.reward_eligible, false);

    if exists (
        select 1
          from public.player_device_logout_rotations as pdlr
          join public.player_account_guests as pag
            on pag.guest_id = pdlr.new_guest_id
          join public.player_accounts as pa
            on pa.id = pag.player_account_id
         where pdlr.new_guest_id = new.guest_id
           and pa.auth_user_id is null
    ) then
        new.eligible_for_league := false;
        new.reward_eligible := false;
    end if;
    return new;
end;
$$;

revoke all on function public.apply_game_result_trust_config()
from public, anon, authenticated, service_role;

-- First claim keeps the anonymous account in place. Recovery into an existing
-- verified account only moves guest ownership. Source economy and result audit
-- rows stay on the anonymous source account and cannot inflate the stable one.
create or replace function public.claim_player_account(
    p_guest_id uuid,
    p_auth_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_source_id uuid;
    v_target_id uuid;
    v_source public.player_accounts;
    v_target public.player_accounts;
    v_claim_type text;
begin
    if p_guest_id is null or p_auth_user_id is null then
        return jsonb_build_object('ok', false, 'reason', 'invalid');
    end if;

    if not exists (
        select 1
          from auth.users as au
         where au.id = p_auth_user_id
           and au.email is not null
           and au.email_confirmed_at is not null
           and exists (
               select 1
                 from auth.identities as ai
                where ai.user_id = au.id
                  and ai.provider = 'google'
           )
    ) then
        return jsonb_build_object('ok', false, 'reason', 'verified_google_required');
    end if;

    perform pg_advisory_xact_lock(hashtextextended(p_auth_user_id::text, 0));
    perform pg_advisory_xact_lock(hashtextextended(p_guest_id::text, 1));
    v_source_id := public.ensure_player_account(p_guest_id);

    select * into v_source
      from public.player_accounts
     where id = v_source_id
     for update;

    if v_source.auth_user_id is not null
       and v_source.auth_user_id <> p_auth_user_id then
        return jsonb_build_object('ok', false, 'reason', 'account_already_claimed');
    end if;

    select * into v_target
      from public.player_accounts
     where auth_user_id = p_auth_user_id
     for update;

    if v_target.id is null then
        update public.player_accounts
           set auth_user_id = p_auth_user_id,
               verified_at = coalesce(verified_at, now()),
               updated_at = now()
         where id = v_source_id
        returning * into v_target;
        v_target_id := v_target.id;
        v_claim_type := 'first_claim';
    elsif v_target.id = v_source_id then
        v_target_id := v_target.id;
        v_claim_type := 'existing';
    else
        v_target_id := v_target.id;
        v_claim_type := 'recovery';

        -- Defense in depth: even if a result pre-dates the logout eligibility
        -- trigger, recovery cannot turn it into a trusted league contribution.
        update public.game_results
           set eligible_for_league = false,
               reward_eligible = false
         where player_account_id = v_source_id;

        update public.quiz_attempts as qa
           set league_eligible_at_start = false
          from public.player_account_guests as pag
         where pag.player_account_id = v_source_id
           and qa.guest_id = pag.guest_id;

        update public.player_account_guests
           set player_account_id = v_target_id,
               linked_at = now()
         where player_account_id = v_source_id;

        update public.player_accounts
           set display_name = coalesce(display_name, v_source.display_name),
               avatar_key = coalesce(avatar_key, v_source.avatar_key),
               updated_at = now()
         where id = v_target_id
        returning * into v_target;

        -- Intentionally retain the anonymous source account and its XP,
        -- events, play progress and game results as non-transferable audit.
    end if;

    select * into v_target
      from public.player_accounts
     where id = v_target_id;

    return jsonb_build_object(
        'ok', true,
        'id', v_target.id,
        'display_name', v_target.display_name,
        'avatar_key', v_target.avatar_key,
        'verified', true,
        'verified_at', v_target.verified_at,
        'claim_type', v_claim_type
    );
end;
$$;

comment on function public.claim_player_account(uuid, uuid) is
    'First-claims an anonymous account or recovers guest ownership without merging anonymous economy into an existing verified Google account.';

revoke all on function public.claim_player_account(uuid, uuid)
from public, anon, authenticated;
grant execute on function public.claim_player_account(uuid, uuid)
to service_role;

-- The signed guest cookie is enough to log a verified account out locally.
-- A live player session, when supplied, is revoked; an expired/revoked one is
-- not required. The rotation record makes retries return the same new guest.
create or replace function public.logout_player_device(
    p_guest_id uuid,
    p_player_session_id uuid,
    p_new_guest_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_player_account_id uuid;
    v_existing_new_guest_id uuid;
    v_table_session_id uuid;
    v_table_id uuid;
    v_last_seen_at timestamptz;
    v_new_table_session_id uuid;
begin
    if p_guest_id is null
       or p_new_guest_id is null
       or p_guest_id = p_new_guest_id then
        return jsonb_build_object('ok', false, 'reason', 'invalid_request');
    end if;

    perform pg_advisory_xact_lock(hashtextextended(p_guest_id::text, 0));

    select pag.player_account_id
      into v_player_account_id
      from public.player_account_guests as pag
      join public.player_accounts as pa
        on pa.id = pag.player_account_id
       and pa.auth_user_id is not null
       and pa.verified_at is not null
     where pag.guest_id = p_guest_id
     for update of pa;

    if v_player_account_id is null then
        return jsonb_build_object('ok', false, 'reason', 'verified_account_required');
    end if;

    if p_player_session_id is not null then
        update public.player_auth_sessions
           set revoked_at = coalesce(revoked_at, v_now),
               last_seen_at = v_now
         where id = p_player_session_id
           and player_account_id = v_player_account_id;
    end if;

    select pdlr.new_guest_id
      into v_existing_new_guest_id
      from public.player_device_logout_rotations as pdlr
     where pdlr.old_guest_id = p_guest_id;

    if v_existing_new_guest_id is not null then
        return jsonb_build_object(
            'ok', true,
            'new_guest_id', v_existing_new_guest_id,
            'table_session_transferred', exists (
                select 1
                  from public.guest_table_sessions as gts
                 where gts.guest_id = v_existing_new_guest_id
                   and gts.status = 'active'
            ),
            'idempotent_replay', true
        );
    end if;

    perform pg_advisory_xact_lock(hashtextextended(p_new_guest_id::text, 0));

    if exists (select 1 from public.guest_sessions where id = p_new_guest_id) then
        return jsonb_build_object('ok', false, 'reason', 'guest_id_conflict');
    end if;

    select gts.id, gts.venue_table_id, gts.last_seen_at
      into v_table_session_id, v_table_id, v_last_seen_at
      from public.guest_table_sessions as gts
      join public.venue_tables as vt
        on vt.id = gts.venue_table_id
       and vt.is_active = true
      join public.venues as v
        on v.id = vt.venue_id
       and v.is_active = true
     where gts.guest_id = p_guest_id
       and gts.status = 'active'
     order by gts.last_seen_at desc
     limit 1
     for update of gts;

    insert into public.guest_sessions (id, last_seen_at)
    values (p_new_guest_id, v_now);

    if v_table_session_id is not null then
        update public.guest_table_sessions
           set status = 'ended',
               ended_at = case
                   when v_last_seen_at < v_now - interval '2 minutes'
                       then v_last_seen_at
                   else v_now
               end,
               last_seen_at = case
                   when v_last_seen_at < v_now - interval '2 minutes'
                       then v_last_seen_at
                   else v_now
               end,
               game_type = null,
               game_started_at = null
         where id = v_table_session_id;

        if v_last_seen_at >= v_now - interval '2 minutes' then
            insert into public.guest_table_sessions (
                guest_id,
                venue_table_id,
                started_at,
                last_seen_at
            )
            values (p_new_guest_id, v_table_id, v_now, v_now)
            returning id into v_new_table_session_id;
        end if;
    end if;

    insert into public.player_device_logout_rotations (
        old_guest_id,
        new_guest_id,
        player_account_id,
        rotated_at
    )
    values (
        p_guest_id,
        p_new_guest_id,
        v_player_account_id,
        v_now
    );

    return jsonb_build_object(
        'ok', true,
        'new_guest_id', p_new_guest_id,
        'table_session_transferred', v_new_table_session_id is not null,
        'idempotent_replay', false
    );
end;
$$;

comment on function public.logout_player_device(uuid, uuid, uuid) is
    'Idempotently rotates a verified customer browser to a new anonymous guest using the signed device identity; a live player session is optional and only that session is revoked.';

revoke all on function public.logout_player_device(uuid, uuid, uuid)
from public, anon, authenticated;
grant execute on function public.logout_player_device(uuid, uuid, uuid)
to service_role;

-- ON DELETE SET NULL is implemented as an update. Clear verified_at in the
-- same row update so the existing account-state constraint remains valid.
create or replace function public.clear_player_verification_on_auth_unlink()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    if old.auth_user_id is not null and new.auth_user_id is null then
        new.verified_at := null;
        new.updated_at := now();
    end if;
    return new;
end;
$$;

create trigger player_accounts_clear_verification_on_auth_unlink
before update of auth_user_id on public.player_accounts
for each row
execute function public.clear_player_verification_on_auth_unlink();

revoke all on function public.clear_player_verification_on_auth_unlink()
from public, anon, authenticated, service_role;
