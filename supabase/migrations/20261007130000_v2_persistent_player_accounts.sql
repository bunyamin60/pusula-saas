-- V2 persistent player identity and account recovery foundation.
-- Guest IDs remain device/audit identities. Player accounts own durable profile,
-- XP, play progress and leaderboard identity across guest devices.

create table public.player_accounts (
    id uuid primary key default gen_random_uuid(),
    auth_user_id uuid unique
        references auth.users(id)
        on delete set null,
    display_name text,
    avatar_key text,
    verified_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    check (display_name is null or char_length(trim(display_name)) between 1 and 32),
    check (avatar_key is null or char_length(avatar_key) <= 160),
    check ((auth_user_id is null and verified_at is null)
        or (auth_user_id is not null and verified_at is not null))
);

create table public.player_account_guests (
    guest_id uuid primary key
        references public.guest_sessions(id)
        on delete cascade,
    player_account_id uuid not null
        references public.player_accounts(id)
        on delete cascade,
    linked_at timestamptz not null default now()
);

create index player_account_guests_account_idx
    on public.player_account_guests (player_account_id, linked_at);

create table public.player_auth_sessions (
    id uuid primary key default gen_random_uuid(),
    player_account_id uuid not null
        references public.player_accounts(id)
        on delete cascade,
    token_hash text not null unique,
    created_at timestamptz not null default now(),
    last_seen_at timestamptz not null default now(),
    expires_at timestamptz not null,
    revoked_at timestamptz,
    check (token_hash ~ '^[0-9a-f]{64}$'),
    check (expires_at > created_at)
);

create index player_auth_sessions_live_idx
    on public.player_auth_sessions (token_hash, expires_at)
    where revoked_at is null;

alter table public.player_accounts enable row level security;
alter table public.player_account_guests enable row level security;
alter table public.player_auth_sessions enable row level security;

revoke all on table public.player_accounts from public, anon, authenticated;
revoke all on table public.player_account_guests from public, anon, authenticated;
revoke all on table public.player_auth_sessions from public, anon, authenticated;

grant select, insert, update, delete on table public.player_accounts to service_role;
grant select, insert, update, delete on table public.player_account_guests to service_role;
grant select, insert, update, delete on table public.player_auth_sessions to service_role;

-- Existing guests receive one anonymous account each. Using the guest UUID as
-- the initial account UUID makes this backfill deterministic and idempotent.
insert into public.player_accounts (id, created_at, updated_at)
select gs.id, gs.created_at, greatest(gs.created_at, gs.last_seen_at)
  from public.guest_sessions as gs
on conflict (id) do nothing;

insert into public.player_account_guests (guest_id, player_account_id, linked_at)
select gs.id, gs.id, gs.created_at
  from public.guest_sessions as gs
on conflict (guest_id) do nothing;

create or replace function public.attach_anonymous_player_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    insert into public.player_accounts (id, created_at, updated_at)
    values (new.id, new.created_at, new.last_seen_at)
    on conflict (id) do nothing;

    insert into public.player_account_guests (guest_id, player_account_id, linked_at)
    values (new.id, new.id, new.created_at)
    on conflict (guest_id) do nothing;
    return new;
end;
$$;

create trigger guest_sessions_attach_player_account
after insert on public.guest_sessions
for each row execute function public.attach_anonymous_player_account();

create or replace function public.ensure_player_account(p_guest_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_account_id uuid;
    v_guest public.guest_sessions;
begin
    if p_guest_id is null then
        raise exception 'invalid_guest';
    end if;

    select * into v_guest
      from public.guest_sessions
     where id = p_guest_id
     for update;
    if v_guest.id is null then
        raise exception 'guest_not_found';
    end if;

    select pag.player_account_id into v_account_id
      from public.player_account_guests as pag
     where pag.guest_id = p_guest_id;
    if v_account_id is not null then
        return v_account_id;
    end if;

    insert into public.player_accounts (id, created_at, updated_at)
    values (p_guest_id, v_guest.created_at, greatest(v_guest.created_at, v_guest.last_seen_at))
    on conflict (id) do nothing;

    insert into public.player_account_guests (guest_id, player_account_id)
    values (p_guest_id, p_guest_id)
    on conflict (guest_id) do update
        set player_account_id = public.player_account_guests.player_account_id
    returning player_account_id into v_account_id;
    return v_account_id;
end;
$$;

-- Durable ownership columns. Existing guest columns remain as immutable audit
-- context and for physical-session checks.
alter table public.guest_play_sessions add column player_account_id uuid;
alter table public.guest_xp_accounts add column player_account_id uuid;
alter table public.guest_xp_events add column player_account_id uuid;
alter table public.game_results add column player_account_id uuid;

update public.guest_play_sessions as gps
   set player_account_id = pag.player_account_id
  from public.player_account_guests as pag
 where pag.guest_id = gps.guest_id;
update public.guest_xp_accounts as gxa
   set player_account_id = pag.player_account_id
  from public.player_account_guests as pag
 where pag.guest_id = gxa.guest_id;
update public.guest_xp_events as gxe
   set player_account_id = pag.player_account_id
  from public.player_account_guests as pag
 where pag.guest_id = gxe.guest_id;
update public.game_results as gr
   set player_account_id = pag.player_account_id
  from public.player_account_guests as pag
 where pag.guest_id = gr.guest_id;

alter table public.guest_play_sessions
    alter column player_account_id set not null,
    add constraint guest_play_sessions_player_account_fk
        foreign key (player_account_id) references public.player_accounts(id) on delete cascade;
alter table public.guest_xp_accounts
    alter column player_account_id set not null,
    add constraint guest_xp_accounts_player_account_fk
        foreign key (player_account_id) references public.player_accounts(id) on delete cascade;
alter table public.guest_xp_events
    alter column player_account_id set not null,
    add constraint guest_xp_events_player_account_fk
        foreign key (player_account_id) references public.player_accounts(id) on delete cascade;
alter table public.game_results
    alter column player_account_id set not null,
    add constraint game_results_player_account_fk
        foreign key (player_account_id) references public.player_accounts(id) on delete cascade;

alter table public.guest_play_sessions
    drop constraint guest_play_sessions_guest_id_venue_id_key;
alter table public.guest_xp_accounts
    drop constraint guest_xp_accounts_guest_id_venue_id_key;

alter table public.guest_play_sessions
    add constraint guest_play_sessions_player_venue_key
        unique (player_account_id, venue_id);
alter table public.guest_xp_accounts
    add constraint guest_xp_accounts_player_venue_key
        unique (player_account_id, venue_id);

drop index guest_xp_events_cooldown_idx;
create index guest_xp_events_player_cooldown_idx
    on public.guest_xp_events (
        player_account_id,
        venue_id,
        activity_name,
        awarded_at desc
    );

create index game_results_player_game_recent_idx
    on public.game_results (
        player_account_id,
        venue_id,
        game_key,
        submitted_at desc
    );

create or replace function public.apply_game_result_player_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    new.player_account_id := public.ensure_player_account(new.guest_id);
    return new;
end;
$$;

create trigger game_results_apply_player_account
before insert on public.game_results
for each row execute function public.apply_game_result_player_account();

create or replace function public.get_player_account(p_guest_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_account_id uuid;
    v_account public.player_accounts;
begin
    v_account_id := public.ensure_player_account(p_guest_id);
    select * into v_account from public.player_accounts where id = v_account_id;
    return jsonb_build_object(
        'id', v_account.id,
        'display_name', v_account.display_name,
        'avatar_key', v_account.avatar_key,
        'verified', v_account.auth_user_id is not null,
        'verified_at', v_account.verified_at
    );
end;
$$;

create or replace function public.update_player_profile(
    p_guest_id uuid,
    p_auth_user_id uuid,
    p_display_name text,
    p_avatar_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_account_id uuid;
    v_account public.player_accounts;
    v_name text := nullif(trim(coalesce(p_display_name, '')), '');
    v_avatar text := nullif(trim(coalesce(p_avatar_key, '')), '');
begin
    if v_name is null or char_length(v_name) > 32 then
        return jsonb_build_object('ok', false, 'reason', 'invalid_profile');
    end if;
    if v_avatar is not null and char_length(v_avatar) > 160 then
        return jsonb_build_object('ok', false, 'reason', 'invalid_profile');
    end if;

    v_account_id := public.ensure_player_account(p_guest_id);
    select * into v_account
      from public.player_accounts
     where id = v_account_id
     for update;

    if v_account.auth_user_id is not null
       and v_account.auth_user_id is distinct from p_auth_user_id then
        return jsonb_build_object('ok', false, 'reason', 'player_auth_required');
    end if;

    update public.player_accounts
       set display_name = v_name,
           avatar_key = v_avatar,
           updated_at = now()
     where id = v_account_id
    returning * into v_account;

    return jsonb_build_object(
        'ok', true,
        'id', v_account.id,
        'display_name', v_account.display_name,
        'avatar_key', v_account.avatar_key,
        'verified', v_account.auth_user_id is not null,
        'verified_at', v_account.verified_at
    );
end;
$$;

-- Only service_role can call this function. It verifies that the supplied auth
-- identity is a real phone-confirmed Supabase user, then atomically claims or
-- merges the guest's anonymous account under that identity.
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
    v_xp public.guest_xp_accounts;
    v_play public.guest_play_sessions;
begin
    if p_guest_id is null or p_auth_user_id is null then
        return jsonb_build_object('ok', false, 'reason', 'invalid');
    end if;

    if not exists (
        select 1 from auth.users as au
         where au.id = p_auth_user_id
           and au.phone is not null
           and au.phone_confirmed_at is not null
    ) then
        return jsonb_build_object('ok', false, 'reason', 'verified_phone_required');
    end if;

    perform pg_advisory_xact_lock(hashtextextended(p_auth_user_id::text, 0));
    perform pg_advisory_xact_lock(hashtextextended(p_guest_id::text, 1));
    v_source_id := public.ensure_player_account(p_guest_id);

    select * into v_source
      from public.player_accounts where id = v_source_id for update;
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
    elsif v_target.id = v_source_id then
        v_target_id := v_target.id;
    else
        v_target_id := v_target.id;

        -- Consolidate venue-scoped XP balances before changing ownership.
        for v_xp in
            select * from public.guest_xp_accounts
             where player_account_id = v_source_id for update
        loop
            insert into public.guest_xp_accounts (
                guest_id, venue_id, xp_total, xp_day, xp_day_earned,
                created_at, updated_at, player_account_id
            ) values (
                v_xp.guest_id, v_xp.venue_id, v_xp.xp_total,
                v_xp.xp_day, v_xp.xp_day_earned,
                v_xp.created_at, now(), v_target_id
            )
            on conflict (player_account_id, venue_id) do update
                set xp_total = public.guest_xp_accounts.xp_total + excluded.xp_total,
                    xp_day = greatest(public.guest_xp_accounts.xp_day, excluded.xp_day),
                    xp_day_earned = case
                        when public.guest_xp_accounts.xp_day = excluded.xp_day
                            then least(100, public.guest_xp_accounts.xp_day_earned + excluded.xp_day_earned)
                        when excluded.xp_day > public.guest_xp_accounts.xp_day
                            then excluded.xp_day_earned
                        else public.guest_xp_accounts.xp_day_earned
                    end,
                    updated_at = now();
        end loop;
        delete from public.guest_xp_accounts where player_account_id = v_source_id;

        -- Preserve play progress per venue without allowing duplicate account rows.
        for v_play in
            select * from public.guest_play_sessions
             where player_account_id = v_source_id for update
        loop
            insert into public.guest_play_sessions (
                guest_id, venue_id, guest_table_session_id, elapsed_seconds,
                last_heartbeat_at, coupon_code, created_at, updated_at,
                player_account_id
            ) values (
                v_play.guest_id, v_play.venue_id, v_play.guest_table_session_id,
                v_play.elapsed_seconds, v_play.last_heartbeat_at, v_play.coupon_code,
                v_play.created_at, now(), v_target_id
            )
            on conflict (player_account_id, venue_id) do update
                set elapsed_seconds = least(1200,
                        public.guest_play_sessions.elapsed_seconds + excluded.elapsed_seconds),
                    last_heartbeat_at = greatest(
                        public.guest_play_sessions.last_heartbeat_at,
                        excluded.last_heartbeat_at),
                    coupon_code = coalesce(
                        public.guest_play_sessions.coupon_code, excluded.coupon_code),
                    updated_at = now();
        end loop;
        delete from public.guest_play_sessions where player_account_id = v_source_id;

        update public.guest_xp_events
           set player_account_id = v_target_id
         where player_account_id = v_source_id;
        update public.game_results
           set player_account_id = v_target_id
         where player_account_id = v_source_id;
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

        delete from public.player_accounts where id = v_source_id;
    end if;

    select * into v_target from public.player_accounts where id = v_target_id;
    return jsonb_build_object(
        'ok', true,
        'id', v_target.id,
        'display_name', v_target.display_name,
        'avatar_key', v_target.avatar_key,
        'verified', true,
        'verified_at', v_target.verified_at
    );
end;
$$;

-- Play-time progress follows the stable player while eligibility still comes
-- from the current guest's fresh table session and venue verification.
create or replace function public.touch_guest_play_session(
    p_guest_id uuid,
    p_playing boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_account_id uuid;
    v_table_session_id uuid;
    v_venue_id uuid;
    v_verified boolean := false;
    v_session public.guest_play_sessions;
    v_delta_seconds integer := 0;
    v_credit_seconds integer := 0;
    v_target_seconds constant integer := 1200;
begin
    if p_guest_id is null then
        return jsonb_build_object('ok', false, 'reason', 'invalid_guest',
            'accrual_allowed', false, 'elapsed_seconds', 0,
            'target_seconds', v_target_seconds, 'unlocked', false, 'coupon_code', null);
    end if;
    v_account_id := public.ensure_player_account(p_guest_id);

    select gts.id, vt.venue_id into v_table_session_id, v_venue_id
      from public.guest_table_sessions as gts
      join public.venue_tables as vt on vt.id = gts.venue_table_id and vt.is_active = true
      join public.venues as v on v.id = vt.venue_id and v.is_active = true
     where gts.guest_id = p_guest_id and gts.status = 'active'
       and gts.last_seen_at >= v_now - interval '2 minutes'
     order by gts.last_seen_at desc limit 1;
    if v_table_session_id is null then
        return jsonb_build_object('ok', true, 'reason', 'active_session_required',
            'accrual_allowed', false, 'elapsed_seconds', 0,
            'target_seconds', v_target_seconds, 'unlocked', false, 'coupon_code', null);
    end if;

    select exists (
        select 1 from public.guest_venue_verifications as gvv
         where gvv.guest_id = p_guest_id and gvv.venue_id = v_venue_id
           and gvv.expires_at > v_now
    ) into v_verified;

    insert into public.guest_play_sessions (
        guest_id, venue_id, guest_table_session_id, last_heartbeat_at, player_account_id
    ) values (p_guest_id, v_venue_id, v_table_session_id, v_now, v_account_id)
    on conflict (player_account_id, venue_id) do nothing;

    select * into v_session from public.guest_play_sessions as gps
     where gps.player_account_id = v_account_id and gps.venue_id = v_venue_id for update;

    if not v_verified then
        update public.guest_play_sessions
           set guest_id = p_guest_id, guest_table_session_id = v_table_session_id,
               last_heartbeat_at = v_now, updated_at = v_now
         where id = v_session.id returning * into v_session;
        return jsonb_build_object('ok', true, 'reason', 'venue_verification_required',
            'accrual_allowed', false, 'elapsed_seconds', v_session.elapsed_seconds,
            'target_seconds', v_target_seconds, 'unlocked', v_session.coupon_code is not null,
            'coupon_code', v_session.coupon_code);
    end if;

    if coalesce(p_playing, false)
       and v_session.guest_table_session_id = v_table_session_id
       and v_session.last_heartbeat_at is not null then
        v_delta_seconds := floor(extract(epoch from (v_now - v_session.last_heartbeat_at)));
        if v_delta_seconds between 1 and 30 then
            v_credit_seconds := least(v_delta_seconds, 15);
        end if;
    end if;

    update public.guest_play_sessions
       set guest_id = p_guest_id, guest_table_session_id = v_table_session_id,
           elapsed_seconds = least(v_target_seconds, elapsed_seconds + v_credit_seconds),
           last_heartbeat_at = v_now, updated_at = v_now
     where id = v_session.id returning * into v_session;
    return jsonb_build_object('ok', true, 'accrual_allowed', true,
        'elapsed_seconds', v_session.elapsed_seconds, 'credited_seconds', v_credit_seconds,
        'target_seconds', v_target_seconds, 'unlocked', v_session.coupon_code is not null,
        'coupon_code', v_session.coupon_code);
end;
$$;

create or replace function public.award_guest_xp(
    p_guest_id uuid,
    p_activity_name text,
    p_score integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_today date := (timezone('Europe/Istanbul', v_now))::date;
    v_daily_cap constant integer := 100;
    v_account_id uuid;
    v_table_session_id uuid;
    v_venue_id uuid;
    v_config public.venue_xp_configs;
    v_account public.guest_xp_accounts;
    v_last_awarded_at timestamptz;
    v_score integer;
    v_computed integer;
    v_granted integer;
    v_day_earned integer;
    v_remaining integer;
    v_play_eligible boolean;
begin
    if p_guest_id is null or nullif(trim(p_activity_name), '') is null then
        return jsonb_build_object('ok', false, 'reason', 'invalid', 'granted', 0, 'accrual_allowed', false);
    end if;
    v_account_id := public.ensure_player_account(p_guest_id);

    select gts.id, vt.venue_id into v_table_session_id, v_venue_id
      from public.guest_table_sessions as gts
      join public.venue_tables as vt on vt.id = gts.venue_table_id and vt.is_active = true
      join public.venues as v on v.id = vt.venue_id and v.is_active = true
     where gts.guest_id = p_guest_id and gts.status = 'active'
       and gts.last_seen_at >= v_now - interval '2 minutes'
     order by gts.last_seen_at desc limit 1;
    if v_table_session_id is null then
        return jsonb_build_object('ok', true, 'reason', 'active_session_required',
            'granted', 0, 'capped', false, 'daily_cap', v_daily_cap, 'accrual_allowed', false);
    end if;
    if not exists (
        select 1 from public.guest_venue_verifications as gvv
         where gvv.guest_id = p_guest_id and gvv.venue_id = v_venue_id and gvv.expires_at > v_now
    ) then
        return jsonb_build_object('ok', true, 'reason', 'venue_verification_required',
            'granted', 0, 'capped', false, 'daily_cap', v_daily_cap, 'accrual_allowed', false);
    end if;

    select * into v_config from public.venue_xp_configs as vxc
     where vxc.venue_id = v_venue_id and vxc.activity_name = trim(p_activity_name)
       and vxc.enabled = true limit 1;
    if v_config.id is null then
        return jsonb_build_object('ok', false, 'reason', 'unknown_activity', 'granted', 0, 'accrual_allowed', true);
    end if;

    if v_config.activity_name in ('quiz', 'blockblast') then
        select exists (
            select 1 from public.guest_play_sessions as gps
             where gps.player_account_id = v_account_id and gps.venue_id = v_venue_id
               and gps.elapsed_seconds >= 30 and gps.last_heartbeat_at >= v_now - interval '3 minutes'
        ) into v_play_eligible;
        if not v_play_eligible then
            return jsonb_build_object('ok', true, 'reason', 'no_play', 'granted', 0,
                'capped', false, 'daily_cap', v_daily_cap, 'accrual_allowed', true);
        end if;
    end if;

    insert into public.guest_xp_accounts (guest_id, venue_id, player_account_id)
    values (p_guest_id, v_venue_id, v_account_id)
    on conflict (player_account_id, venue_id) do nothing;
    select * into v_account from public.guest_xp_accounts as gxa
     where gxa.player_account_id = v_account_id and gxa.venue_id = v_venue_id for update;

    select max(gxe.awarded_at) into v_last_awarded_at
      from public.guest_xp_events as gxe
     where gxe.player_account_id = v_account_id and gxe.venue_id = v_venue_id
       and gxe.activity_name = v_config.activity_name;
    if v_last_awarded_at is not null
       and v_last_awarded_at + make_interval(secs => v_config.cooldown_seconds) > v_now then
        return jsonb_build_object('ok', true, 'reason', 'cooldown', 'granted', 0,
            'capped', false, 'xp_total', v_account.xp_total,
            'xp_day_earned', case when v_account.xp_day = v_today then v_account.xp_day_earned else 0 end,
            'daily_cap', v_daily_cap,
            'retry_at', v_last_awarded_at + make_interval(secs => v_config.cooldown_seconds),
            'accrual_allowed', true);
    end if;

    v_score := case when p_score is null then null else least(1000000, greatest(0, p_score)) end;
    if v_config.multiplier > 0 and coalesce(v_score, 0) > 0 then
        v_computed := floor(v_score::double precision * v_config.multiplier)::integer;
    else
        v_computed := greatest(0, v_config.base_xp);
    end if;
    v_computed := greatest(0, least(v_computed, v_config.max_xp_per_action));
    if v_computed <= 0 then
        return jsonb_build_object('ok', false, 'reason', 'zero_xp', 'granted', 0, 'accrual_allowed', true);
    end if;

    v_day_earned := case when v_account.xp_day = v_today then v_account.xp_day_earned else 0 end;
    v_remaining := greatest(0, v_daily_cap - v_day_earned);
    if v_remaining <= 0 then
        return jsonb_build_object('ok', true, 'reason', 'daily_cap', 'granted', 0,
            'capped', true, 'xp_total', v_account.xp_total,
            'xp_day_earned', v_day_earned, 'daily_cap', v_daily_cap, 'accrual_allowed', true);
    end if;

    v_granted := least(v_computed, v_remaining);
    update public.guest_xp_accounts
       set guest_id = p_guest_id, xp_total = xp_total + v_granted,
           xp_day = v_today, xp_day_earned = v_day_earned + v_granted, updated_at = v_now
     where id = v_account.id returning * into v_account;
    insert into public.guest_xp_events (
        guest_id, venue_id, guest_table_session_id, activity_name,
        submitted_score, computed_xp, granted_xp, awarded_at, player_account_id
    ) values (
        p_guest_id, v_venue_id, v_table_session_id, v_config.activity_name,
        v_score, v_computed, v_granted, v_now, v_account_id
    );
    return jsonb_build_object('ok', true, 'capped', v_account.xp_day_earned >= v_daily_cap,
        'granted', v_granted, 'computed', v_computed, 'xp_total', v_account.xp_total,
        'xp_day_earned', v_account.xp_day_earned, 'daily_cap', v_daily_cap, 'accrual_allowed', true);
end;
$$;

-- Game leaderboards group by stable account. Profile fields are read live from
-- player_accounts, so a later profile creation updates historical scores.
create or replace function public.get_guest_game_leaderboard(
    p_guest_id uuid,
    p_game_key text,
    p_category text default null
)
returns table (
    player_key uuid, nickname text, avatar_url text, raw_score integer,
    submitted_at timestamptz, rank bigint, is_current boolean,
    category text, week_start date
)
language plpgsql stable security definer set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_week_start date := date_trunc('week', timezone('Europe/Istanbul', v_now))::date;
    v_venue_id uuid;
    v_account_id uuid;
    v_game_key text := lower(trim(coalesce(p_game_key, '')));
    v_category text := case when p_category is null or trim(p_category) = '' then null else lower(trim(p_category)) end;
begin
    select pag.player_account_id into v_account_id
      from public.player_account_guests as pag
     where pag.guest_id = p_guest_id;
    select vt.venue_id into v_venue_id
      from public.guest_table_sessions as gts
      join public.venue_tables as vt on vt.id = gts.venue_table_id and vt.is_active = true
      join public.venues as v on v.id = vt.venue_id and v.is_active = true
     where gts.guest_id = p_guest_id and gts.status = 'active'
       and gts.last_seen_at >= v_now - interval '2 minutes'
     order by gts.last_seen_at desc limit 1;
    if v_account_id is null or v_venue_id is null or not exists (
        select 1 from public.leaderboard_game_configs as lgc
         where lgc.game_key = v_game_key and lgc.is_active = true
    ) then return; end if;

    return query
    with scoped as (
        select gr.* from public.game_results as gr
         where gr.venue_id = v_venue_id and gr.week_start = v_week_start
           and gr.game_key = v_game_key and (v_category is null or gr.category = v_category)
    ), best as (
        select distinct on (scoped.player_account_id) scoped.* from scoped
         order by scoped.player_account_id, scoped.raw_score desc,
            scoped.response_time_ms asc nulls last, scoped.submitted_at asc, scoped.id asc
    ), ranked as (
        select best.*, row_number() over (
            order by best.raw_score desc, best.response_time_ms asc nulls last,
                best.submitted_at asc, best.id asc
        )::bigint as leaderboard_rank from best
    )
    select ranked.player_account_id,
        coalesce(pa.display_name, vt.name || ' Misafiri', nullif(ranked.nickname, ''), 'Misafir'),
        coalesce(pa.avatar_key, ranked.avatar_url), ranked.raw_score,
        ranked.submitted_at, ranked.leaderboard_rank,
        ranked.player_account_id = v_account_id, ranked.category, ranked.week_start
      from ranked
      join public.player_accounts as pa on pa.id = ranked.player_account_id
      left join public.guest_table_sessions as gts on gts.id = ranked.guest_table_session_id
      left join public.venue_tables as vt on vt.id = gts.venue_table_id
     where ranked.leaderboard_rank <= 10 or ranked.player_account_id = v_account_id
     order by ranked.leaderboard_rank;
end;
$$;

create or replace function public.calculate_reward_eligible_weekly_league(
    p_venue_id uuid,
    p_week_start date
)
returns table (
    guest_id uuid, player_key uuid, nickname text, avatar_url text,
    total_league_points integer, best_game_points integer,
    contributing_games integer, first_contribution_at timestamptz
)
language sql stable security definer set search_path = ''
as $$
    with best_game_results as (
        select distinct on (gr.player_account_id, gr.game_key)
            gr.id, gr.guest_id, gr.player_account_id, gr.game_key, gr.raw_score,
            gr.response_time_ms, gr.nickname, gr.avatar_url, gr.submitted_at,
            vt.name as table_name
          from public.game_results as gr
          left join public.guest_table_sessions as gts on gts.id = gr.guest_table_session_id
          left join public.venue_tables as vt on vt.id = gts.venue_table_id
         where gr.venue_id = p_venue_id and gr.week_start = p_week_start
           and gr.eligible_for_league = true and gr.reward_eligible = true
           and gr.trust_level = 'server_authoritative'
         order by gr.player_account_id, gr.game_key, gr.raw_score desc,
            gr.response_time_ms asc nulls last, gr.submitted_at asc, gr.id asc
    ), ranked_games as (
        select bgr.*, row_number() over (
            partition by bgr.game_key order by bgr.raw_score desc,
                bgr.response_time_ms asc nulls last, bgr.submitted_at asc, bgr.id asc
        )::integer as game_rank from best_game_results as bgr
    ), scored_games as (
        select rg.*, coalesce(lrp.league_points, 0)::integer as league_points
          from ranked_games as rg left join public.league_rank_points as lrp on lrp.rank = rg.game_rank
    ), contribution_order as (
        select sg.*, row_number() over (
            partition by sg.player_account_id order by sg.league_points desc,
                sg.raw_score desc, sg.response_time_ms asc nulls last,
                sg.game_key asc, sg.submitted_at asc, sg.id asc
        )::integer as contribution_rank
          from scored_games as sg where sg.league_points > 0
    ), selected as (
        select co.* from contribution_order as co
          join public.venue_league_settings as vls on vls.venue_id = p_venue_id
         where co.contribution_rank <= vls.best_game_limit
    )
    select (array_agg(selected.guest_id order by selected.submitted_at desc, selected.id desc))[1],
        selected.player_account_id,
        coalesce(pa.display_name,
            (array_agg(selected.table_name || ' Misafiri'
                order by selected.submitted_at desc, selected.id desc))[1],
            (array_agg(selected.nickname order by selected.submitted_at desc, selected.id desc))[1],
            'Misafir'),
        coalesce(pa.avatar_key,
            (array_agg(selected.avatar_url order by (selected.avatar_url is not null) desc,
                selected.submitted_at desc, selected.id desc))[1]),
        sum(selected.league_points)::integer, max(selected.league_points)::integer,
        count(*)::integer, min(selected.submitted_at)
      from selected join public.player_accounts as pa on pa.id = selected.player_account_id
     group by selected.player_account_id, pa.display_name, pa.avatar_key;
$$;

create or replace function public.calculate_weekly_league(p_venue_id uuid, p_week_start date)
returns table (
    guest_id uuid, player_key uuid, nickname text, avatar_url text,
    total_league_points integer, best_game_points integer,
    contributing_games integer, first_contribution_at timestamptz
)
language sql stable security definer set search_path = ''
as $$ select * from public.calculate_reward_eligible_weekly_league(p_venue_id, p_week_start); $$;

create or replace function public.get_guest_weekly_leaderboard(p_guest_id uuid)
returns table (
    player_key uuid, nickname text, avatar_url text, league_points integer,
    best_game_points integer, contributing_games integer,
    first_contribution_at timestamptz, rank bigint, is_current boolean, week_start date
)
language plpgsql stable security definer set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_week_start date := date_trunc('week', timezone('Europe/Istanbul', v_now))::date;
    v_venue_id uuid;
    v_account_id uuid;
begin
    select pag.player_account_id into v_account_id
      from public.player_account_guests as pag
     where pag.guest_id = p_guest_id;
    select vt.venue_id into v_venue_id
      from public.guest_table_sessions as gts
      join public.venue_tables as vt on vt.id = gts.venue_table_id and vt.is_active = true
      join public.venues as v on v.id = vt.venue_id and v.is_active = true
     where gts.guest_id = p_guest_id and gts.status = 'active'
       and gts.last_seen_at >= v_now - interval '2 minutes'
     order by gts.last_seen_at desc limit 1;
    if v_account_id is null or v_venue_id is null then return; end if;

    return query
    with ranked as (
        select league.*, row_number() over (
            order by league.total_league_points desc, league.best_game_points desc,
                league.first_contribution_at asc, league.player_key asc
        )::bigint as league_rank
          from public.calculate_weekly_league(v_venue_id, v_week_start) as league
    )
    select ranked.player_key, ranked.nickname, ranked.avatar_url,
        ranked.total_league_points, ranked.best_game_points, ranked.contributing_games,
        ranked.first_contribution_at, ranked.league_rank,
        ranked.player_key = v_account_id, v_week_start
      from ranked
     where ranked.league_rank <= 10 or ranked.player_key = v_account_id
     order by ranked.league_rank;
end;
$$;

-- Reassert least privilege for every new/replaced entry point.
revoke all on function public.attach_anonymous_player_account() from public, anon, authenticated;
revoke all on function public.ensure_player_account(uuid) from public, anon, authenticated;
revoke all on function public.apply_game_result_player_account() from public, anon, authenticated;
revoke all on function public.get_player_account(uuid) from public, anon, authenticated;
revoke all on function public.update_player_profile(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.claim_player_account(uuid, uuid) from public, anon, authenticated;
revoke all on function public.touch_guest_play_session(uuid, boolean) from public, anon, authenticated;
revoke all on function public.award_guest_xp(uuid, text, integer) from public, anon, authenticated;
revoke all on function public.get_guest_game_leaderboard(uuid, text, text) from public, anon, authenticated;
revoke all on function public.calculate_reward_eligible_weekly_league(uuid, date) from public, anon, authenticated;
revoke all on function public.calculate_weekly_league(uuid, date) from public, anon, authenticated;
revoke all on function public.get_guest_weekly_leaderboard(uuid) from public, anon, authenticated;

grant execute on function public.ensure_player_account(uuid) to service_role;
grant execute on function public.get_player_account(uuid) to service_role;
grant execute on function public.update_player_profile(uuid, uuid, text, text) to service_role;
grant execute on function public.claim_player_account(uuid, uuid) to service_role;
grant execute on function public.touch_guest_play_session(uuid, boolean) to service_role;
grant execute on function public.award_guest_xp(uuid, text, integer) to service_role;
grant execute on function public.get_guest_game_leaderboard(uuid, text, text) to service_role;
grant execute on function public.calculate_reward_eligible_weekly_league(uuid, date) to service_role;
grant execute on function public.calculate_weekly_league(uuid, date) to service_role;
grant execute on function public.get_guest_weekly_leaderboard(uuid) to service_role;
