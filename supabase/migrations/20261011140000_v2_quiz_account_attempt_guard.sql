-- V2-04C.1 follow-up: daily Quiz league eligibility belongs to the stable
-- player account, not to a replaceable guest/device identity.

create or replace function public.enforce_logout_guest_quiz_eligibility()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_player_account_id uuid;
    v_daily_limit integer;
    v_eligible_count integer;
begin
    select pag.player_account_id
      into v_player_account_id
      from public.player_account_guests as pag
     where pag.guest_id = new.guest_id;

    if v_player_account_id is null then
        new.league_eligible_at_start := false;
        return new;
    end if;

    -- Logout-generated anonymous contexts never consume or create a trusted
    -- league contribution. Once claimed/recovered, future attempts are checked
    -- against the stable account-wide daily limit below.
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
        return new;
    end if;

    if coalesce(new.league_eligible_at_start, false) = false then
        return new;
    end if;

    perform pg_advisory_xact_lock(
        hashtextextended(
            v_player_account_id::text || ':' || new.venue_id::text || ':'
                || new.eligibility_day::text || ':quiz-daily-eligibility',
            0
        )
    );

    select vqs.daily_eligible_attempt_limit
      into v_daily_limit
      from public.venue_quiz_settings as vqs
     where vqs.venue_id = new.venue_id;

    if v_daily_limit is null or v_daily_limit <= 0 then
        new.league_eligible_at_start := false;
        return new;
    end if;

    select count(*)::integer
      into v_eligible_count
      from public.quiz_attempts as qa
      join public.player_account_guests as pag
        on pag.guest_id = qa.guest_id
     where pag.player_account_id = v_player_account_id
       and qa.venue_id = new.venue_id
       and qa.eligibility_day = new.eligibility_day
       and qa.league_eligible_at_start = true
       and qa.id <> new.id;

    if v_eligible_count >= v_daily_limit then
        new.league_eligible_at_start := false;
    end if;

    return new;
end;
$$;

comment on function public.enforce_logout_guest_quiz_eligibility() is
    'Prevents logout contexts from entering the trusted league and enforces the venue daily Quiz eligibility limit across every guest linked to one stable player account.';

revoke all on function public.enforce_logout_guest_quiz_eligibility()
from public, anon, authenticated, service_role;
