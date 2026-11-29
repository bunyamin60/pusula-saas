-- Atomic authorization for game earnings. This follows the two unapplied
-- module migrations. Existing calculation/Quiz bodies are retained privately.
create function public.lock_guest_game_accrual_context(
    p_guest_id uuid,
    p_expected_session_id uuid default null
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
    v_session public.guest_table_sessions;
    v_table public.venue_tables;
    v_venue public.venues;
    v_package text;
    v_expires_at timestamptz;
begin
    if p_guest_id is null then
        raise exception using errcode = 'P0001', message = 'active_session_required';
    end if;

    -- Same key/order as join_guest_table, touch_guest_table_session and logout.
    -- The guest row and active-session row additionally protect against direct
    -- row updates; the unique active-session index prevents a second active row.
    perform pg_advisory_xact_lock(hashtextextended(p_guest_id::text, 0));
    perform 1 from public.guest_sessions where id = p_guest_id for update;
    if not found then
        raise exception using errcode = 'P0001', message = 'active_session_required';
    end if;

    select * into v_session from public.guest_table_sessions
     where guest_id = p_guest_id and status = 'active'
     order by last_seen_at desc, id limit 1 for update;
    if not found then
        raise exception using errcode = 'P0001', message = 'active_session_required';
    end if;
    if p_expected_session_id is not null and v_session.id <> p_expected_session_id then
        raise exception using errcode = 'P0001', message = 'guest-session-changed';
    end if;

    select * into v_table from public.venue_tables
     where id = v_session.venue_table_id for share;
    if not found or not v_table.is_active then
        raise exception using errcode = 'P0001', message = 'active_session_required';
    end if;
    select * into v_venue from public.venues where id = v_table.venue_id for share;
    if not found or not v_venue.is_active then
        raise exception using errcode = 'P0001', message = 'active_session_required';
    end if;

    -- FOR SHARE, not FOR KEY SHARE: package/is_active changes are non-key
    -- updates and must wait until the earning transaction commits or aborts.
    select package into v_package from public.venue_module_settings
     where venue_id = v_venue.id for share;
    if not found then
        raise exception using errcode = 'P0001', message = 'module-settings-unavailable';
    end if;
    if v_package <> 'games' then
        raise exception using errcode = 'P0001', message = 'module-disabled';
    end if;

    select expires_at into v_expires_at from public.guest_venue_verifications
     where guest_id = p_guest_id and venue_id = v_venue.id for share;

    -- Transaction-start now() can be old after waiting for a lock. Recheck
    -- physical freshness and verification using wall time after all locks.
    if v_session.last_seen_at < clock_timestamp() - interval '2 minutes' then
        raise exception using errcode = 'P0001', message = 'active_session_required';
    end if;
    if v_expires_at is null or v_expires_at <= clock_timestamp() then
        raise exception using errcode = 'P0001', message = 'venue_verification_required';
    end if;
    return v_venue.id;
end;
$$;

revoke all on function public.lock_guest_game_accrual_context(uuid, uuid)
from public, anon, authenticated, service_role;

alter function public.touch_guest_play_session(uuid, boolean)
    rename to touch_guest_play_session_accrual_internal;
revoke all on function public.touch_guest_play_session_accrual_internal(uuid, boolean)
from public, anon, authenticated, service_role;

create function public.touch_guest_play_session(
    p_guest_id uuid, p_playing boolean default false,
    p_expected_session_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
begin
    perform public.lock_guest_game_accrual_context(p_guest_id, p_expected_session_id);
    return public.touch_guest_play_session_accrual_internal(p_guest_id, p_playing);
end;
$$;
revoke all on function public.touch_guest_play_session(uuid, boolean, uuid)
from public, anon, authenticated;
grant execute on function public.touch_guest_play_session(uuid, boolean, uuid) to service_role;

alter function public.award_guest_xp(uuid, text, integer)
    rename to award_guest_xp_accrual_internal;
revoke all on function public.award_guest_xp_accrual_internal(uuid, text, integer)
from public, anon, authenticated, service_role;

create function public.award_guest_xp(
    p_guest_id uuid, p_activity_name text, p_score integer default null,
    p_expected_session_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
begin
    perform public.lock_guest_game_accrual_context(p_guest_id, p_expected_session_id);
    return public.award_guest_xp_accrual_internal(p_guest_id, p_activity_name, p_score);
end;
$$;
revoke all on function public.award_guest_xp(uuid, text, integer, uuid)
from public, anon, authenticated;
grant execute on function public.award_guest_xp(uuid, text, integer, uuid) to service_role;

-- Quiz completion and game score insertion create future reward-eligible
-- contributions. They must not retain the same cross-venue race either.
alter function public.submit_quiz_answer(uuid, uuid, text, integer)
    rename to submit_quiz_answer_accrual_internal;
revoke all on function public.submit_quiz_answer_accrual_internal(uuid, uuid, text, integer)
from public, anon, authenticated, service_role;

create function public.submit_quiz_answer(
    p_guest_id uuid, p_attempt_id uuid, p_question_id text, p_answer_index integer,
    p_expected_session_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
begin
    perform public.lock_guest_game_accrual_context(p_guest_id, p_expected_session_id);
    return public.submit_quiz_answer_accrual_internal(
        p_guest_id, p_attempt_id, p_question_id, p_answer_index
    );
end;
$$;
revoke all on function public.submit_quiz_answer(uuid, uuid, text, integer, uuid)
from public, anon, authenticated;
grant execute on function public.submit_quiz_answer(uuid, uuid, text, integer, uuid) to service_role;

alter function public.submit_game_result(uuid, text, integer, text, text, text, uuid)
    rename to submit_game_result_accrual_internal;
revoke all on function public.submit_game_result_accrual_internal(uuid, text, integer, text, text, text, uuid)
from public, anon, authenticated, service_role;

create function public.submit_game_result(
    p_guest_id uuid, p_game_key text, p_raw_score integer,
    p_category text default '', p_nickname text default null,
    p_avatar_url text default null, p_submission_key uuid default null,
    p_expected_session_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
begin
    perform public.lock_guest_game_accrual_context(p_guest_id, p_expected_session_id);
    return public.submit_game_result_accrual_internal(
        p_guest_id, p_game_key, p_raw_score, p_category,
        p_nickname, p_avatar_url, p_submission_key
    );
end;
$$;
revoke all on function public.submit_game_result(uuid, text, integer, text, text, text, uuid, uuid)
from public, anon, authenticated;
grant execute on function public.submit_game_result(uuid, text, integer, text, text, text, uuid, uuid)
to service_role;

-- Recheck at the actual economic mutation too. The retained calculation may
-- wait on a stable-account balance or Quiz attempt shared with another guest.
-- Wall time/TTL can expire during that wait even though package/session rows
-- are already locked. These triggers also bind every written venue/session to
-- the authorized context rather than trusting a preflight result.
create function public.enforce_game_accrual_write_context()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
    v_expected_session_id uuid;
    v_venue_id uuid;
begin
    if tg_table_name = 'guest_xp_accounts' then
        if tg_op = 'INSERT' then
            if new.xp_total = 0 and new.xp_day_earned = 0 then return new; end if;
        elsif new.xp_total <= old.xp_total and new.xp_day_earned <= old.xp_day_earned then
            return new;
        end if;
    elsif tg_table_name = 'guest_play_sessions' then
        if tg_op = 'INSERT' then
            if new.elapsed_seconds = 0 and new.coupon_code is null then return new; end if;
        elsif new.elapsed_seconds <= old.elapsed_seconds and new.coupon_code is not distinct from old.coupon_code then
            return new;
        end if;
        v_expected_session_id := new.guest_table_session_id;
    elsif tg_table_name = 'guest_xp_events' then
        if new.granted_xp <= 0 then return new; end if;
        v_expected_session_id := new.guest_table_session_id;
    elsif tg_table_name = 'game_results' then
        v_expected_session_id := new.guest_table_session_id;
    end if;

    v_venue_id := public.lock_guest_game_accrual_context(new.guest_id, v_expected_session_id);
    if v_venue_id <> new.venue_id then
        raise exception using errcode = 'P0001', message = 'guest-session-changed';
    end if;
    return new;
end;
$$;

revoke all on function public.enforce_game_accrual_write_context()
from public, anon, authenticated, service_role;

create trigger guest_play_sessions_enforce_accrual_context
before insert or update of elapsed_seconds, coupon_code on public.guest_play_sessions
for each row execute function public.enforce_game_accrual_write_context();
create trigger guest_xp_accounts_enforce_accrual_context
before insert or update of xp_total, xp_day_earned on public.guest_xp_accounts
for each row execute function public.enforce_game_accrual_write_context();
create trigger guest_xp_events_enforce_accrual_context
before insert on public.guest_xp_events
for each row execute function public.enforce_game_accrual_write_context();
create trigger game_results_enforce_accrual_context
before insert on public.game_results
for each row execute function public.enforce_game_accrual_write_context();

-- The legacy weekly stamp settler chooses a different customers row and does
-- not implement the V2 verified-recipient contract. Keep it closed rather than
-- creating a reward via an unrelated guest's authorization. No data is deleted.
do $$
begin
    if to_regprocedure('public.settle_weekly_leader_stamp(text)') is not null then
        execute 'revoke all on function public.settle_weekly_leader_stamp(text) from public, anon, authenticated, service_role';
    end if;
end;
$$;
