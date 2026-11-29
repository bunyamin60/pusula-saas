-- Shopping loyalty only. No XP, game, QR, geolocation or OAuth changes.
-- Depends on V2 player_accounts, venue_members, venue_module_settings and
-- venue_loyalty_settings. Apply only after reviewing the pending chain.
create table public.loyalty_accounts (
    id uuid primary key default gen_random_uuid(),
    venue_id uuid not null references public.venues(id) on delete restrict,
    player_account_id uuid not null references public.player_accounts(id) on delete restrict,
    stamp_balance bigint not null default 0 check (stamp_balance >= 0),
    lifetime_stamps_earned bigint not null default 0 check (lifetime_stamps_earned >= stamp_balance),
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (venue_id, player_account_id),
    unique (id, venue_id, player_account_id)
);

-- Future completed redemptions, not a coupon API or an issued reward system.
-- There is intentionally no application write grant or redemption RPC yet.
-- Cost/description snapshots preserve the agreement if venue settings change.
create table public.loyalty_reward_redemptions (
    id uuid primary key default gen_random_uuid(),
    loyalty_account_id uuid not null,
    venue_id uuid not null,
    player_account_id uuid not null,
    stamp_cost integer not null check (stamp_cost between 1 and 30),
    reward_description text not null check (length(btrim(reward_description)) between 1 and 500),
    idempotency_key uuid not null,
    redemption_reference text not null check (
        redemption_reference = btrim(redemption_reference)
        and length(redemption_reference) between 1 and 120
    ),
    actor_user_id uuid not null,
    actor_member_id uuid not null,
    actor_role text not null check (actor_role = 'owner'),
    redeemed_at timestamptz not null default clock_timestamp(),
    foreign key (loyalty_account_id, venue_id, player_account_id)
        references public.loyalty_accounts(id, venue_id, player_account_id) on delete restrict,
    unique (venue_id, idempotency_key),
    unique (venue_id, redemption_reference),
    unique (id, loyalty_account_id, venue_id, player_account_id)
);

create table public.loyalty_stamp_events (
    id uuid primary key default gen_random_uuid(),
    loyalty_account_id uuid not null,
    venue_id uuid not null,
    player_account_id uuid not null,
    event_type text not null check (event_type in ('purchase_stamp', 'reward_redemption')),
    stamp_delta integer not null,
    balance_before bigint not null check (balance_before >= 0),
    balance_after bigint not null check (balance_after >= 0),
    stamp_goal integer not null check (stamp_goal between 1 and 30),
    reward_description text not null check (length(btrim(reward_description)) between 1 and 500),
    idempotency_key uuid not null,
    transaction_reference text not null check (
        transaction_reference = btrim(transaction_reference)
        and length(transaction_reference) between 1 and 120
    ),
    actor_user_id uuid not null,
    actor_member_id uuid not null,
    actor_role text not null check (actor_role = 'owner'),
    created_at timestamptz not null default clock_timestamp(),
    redemption_id uuid unique,
    foreign key (loyalty_account_id, venue_id, player_account_id)
        references public.loyalty_accounts(id, venue_id, player_account_id) on delete restrict,
    foreign key (redemption_id, loyalty_account_id, venue_id, player_account_id)
        references public.loyalty_reward_redemptions(id, loyalty_account_id, venue_id, player_account_id)
        on delete restrict,
    check (balance_after = balance_before + stamp_delta),
    check (
        (event_type = 'purchase_stamp' and stamp_delta = 1 and redemption_id is null)
        or (event_type = 'reward_redemption' and stamp_delta = -stamp_goal and redemption_id is not null)
    ),
    unique (venue_id, idempotency_key),
    unique (venue_id, event_type, transaction_reference)
);

-- Actor IDs are immutable historical snapshots of existing auth.users and
-- venue_members IDs, resolved by the RPC. No parallel staff identity table.
-- Deliberately no actor FK: later membership revocation/auth deletion must not
-- erase audit history or be prevented by a historical transaction.
comment on table public.loyalty_stamp_events is
    'Append-only shopping-stamp audit. Actor/venue/player, reference, goal, reward and balance are snapshotted; never derived from game XP.';
comment on table public.loyalty_accounts is
    'Per-venue balance owned by an existing stable player account. OAuth recovery does not merge anonymous balances, matching the existing account security policy.';

create index loyalty_stamp_events_account_time_idx
    on public.loyalty_stamp_events(loyalty_account_id, created_at desc, id);
create index loyalty_reward_redemptions_account_time_idx
    on public.loyalty_reward_redemptions(loyalty_account_id, redeemed_at desc, id);

alter table public.loyalty_accounts enable row level security;
alter table public.loyalty_stamp_events enable row level security;
alter table public.loyalty_reward_redemptions enable row level security;

revoke all on public.loyalty_accounts, public.loyalty_stamp_events,
    public.loyalty_reward_redemptions from public, anon, authenticated, service_role;
grant select on public.loyalty_accounts, public.loyalty_stamp_events,
    public.loyalty_reward_redemptions to authenticated, service_role;

create policy owners_read_loyalty_accounts on public.loyalty_accounts
for select to authenticated using (exists (
    select 1 from public.venue_members vm join public.venues v on v.id = vm.venue_id
    where vm.venue_id = loyalty_accounts.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
));
create policy owners_read_loyalty_stamp_events on public.loyalty_stamp_events
for select to authenticated using (exists (
    select 1 from public.venue_members vm join public.venues v on v.id = vm.venue_id
    where vm.venue_id = loyalty_stamp_events.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
));
create policy owners_read_loyalty_reward_redemptions on public.loyalty_reward_redemptions
for select to authenticated using (exists (
    select 1 from public.venue_members vm join public.venues v on v.id = vm.venue_id
    where vm.venue_id = loyalty_reward_redemptions.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
));

create function public.reject_loyalty_audit_mutation()
returns trigger language plpgsql set search_path = '' as $$
begin
    raise exception using errcode = 'P0001', message = 'loyalty-audit-immutable';
end;
$$;
revoke all on function public.reject_loyalty_audit_mutation()
from public, anon, authenticated, service_role;

create trigger loyalty_stamp_events_immutable
before update or delete or truncate on public.loyalty_stamp_events
for each statement execute function public.reject_loyalty_audit_mutation();
create trigger loyalty_reward_redemptions_immutable
before update or delete or truncate on public.loyalty_reward_redemptions
for each statement execute function public.reject_loyalty_audit_mutation();

-- No HTTP endpoint is introduced. The eventual merchant endpoint must use the
-- authenticated merchant SSR client; it must NOT forward a service-role actor.
-- MVP personnel authorization remains owner-only, as in merchantAuth.ts.
create function public.award_loyalty_purchase_stamp(
    p_venue_member_id uuid,
    p_player_account_id uuid,
    p_idempotency_key uuid,
    p_purchase_reference text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_actor uuid := auth.uid();
    v_member public.venue_members;
    v_modules public.venue_module_settings;
    v_settings public.venue_loyalty_settings;
    v_player_auth_user_id uuid;
    v_account public.loyalty_accounts;
    v_event public.loyalty_stamp_events;
    v_reference text := btrim(p_purchase_reference);
    v_active boolean;
    v_duplicate boolean := false;
    v_now timestamptz;
begin
    if v_actor is null then
        raise exception using errcode = 'P0001', message = 'loyalty-auth-required';
    end if;
    if p_venue_member_id is null or p_player_account_id is null or p_idempotency_key is null
       or v_reference is null or length(v_reference) not between 1 and 120 then
        raise exception using errcode = 'P0001', message = 'loyalty-invalid-request';
    end if;

    -- Venue and actor come only from this live membership, not a client venue
    -- or actor claim. Locks hold authorization through the actual balance write.
    select * into v_member from public.venue_members
     where id = p_venue_member_id and user_id = v_actor for share;
    if not found or v_member.role <> 'owner' then
        raise exception using errcode = 'P0001', message = 'loyalty-owner-required';
    end if;
    select is_active into v_active from public.venues where id = v_member.venue_id for share;
    if not found or not v_active then
        raise exception using errcode = 'P0001', message = 'loyalty-venue-inactive';
    end if;

    -- Intentional MVP serialization per venue: both idempotency checks and
    -- balance writes are atomic, even across different customers/owners.
    -- UPDATE also serializes with owner opt-out/platform package changes.
    select * into v_modules from public.venue_module_settings
     where venue_id = v_member.venue_id for update;
    if not found then
        raise exception using errcode = 'P0001', message = 'module-settings-unavailable';
    end if;
    if not (v_modules.package = 'loyalty'
        or (v_modules.package = 'games' and v_modules.loyalty_enabled)) then
        raise exception using errcode = 'P0001', message = 'loyalty-module-disabled';
    end if;
    select * into v_settings from public.venue_loyalty_settings
     where venue_id = v_member.venue_id for share;
    if not found then
        raise exception using errcode = 'P0001', message = 'loyalty-settings-unavailable';
    end if;
    select auth_user_id into v_player_auth_user_id from public.player_accounts
     where id = p_player_account_id for share;
    if not found then
        raise exception using errcode = 'P0001', message = 'loyalty-player-not-found';
    end if;
    if v_player_auth_user_id = v_actor then
        raise exception using errcode = 'P0001', message = 'loyalty-self-award-forbidden';
    end if;

    select * into v_event from public.loyalty_stamp_events
     where venue_id = v_member.venue_id and idempotency_key = p_idempotency_key;
    if found and (v_event.player_account_id <> p_player_account_id
        or v_event.transaction_reference <> v_reference or v_event.event_type <> 'purchase_stamp') then
        raise exception using errcode = 'P0001', message = 'loyalty-idempotency-conflict';
    end if;
    if v_event.id is null then
        -- A different key cannot award this purchase a second time either.
        select * into v_event from public.loyalty_stamp_events
         where venue_id = v_member.venue_id and event_type = 'purchase_stamp'
           and transaction_reference = v_reference;
        if found and v_event.player_account_id <> p_player_account_id then
            raise exception using errcode = 'P0001', message = 'loyalty-purchase-conflict';
        end if;
    end if;
    if v_event.id is not null then
        v_duplicate := true;
    else
        insert into public.loyalty_accounts(venue_id, player_account_id)
        values (v_member.venue_id, p_player_account_id)
        on conflict (venue_id, player_account_id) do nothing;
        select * into v_account from public.loyalty_accounts
         where venue_id = v_member.venue_id and player_account_id = p_player_account_id for update;
        v_now := clock_timestamp();
        update public.loyalty_accounts
           set stamp_balance = stamp_balance + 1,
               lifetime_stamps_earned = lifetime_stamps_earned + 1, updated_at = v_now
         where id = v_account.id;
        insert into public.loyalty_stamp_events (
            loyalty_account_id, venue_id, player_account_id, event_type, stamp_delta,
            balance_before, balance_after, stamp_goal, reward_description, idempotency_key,
            transaction_reference, actor_user_id, actor_member_id, actor_role, created_at
        ) values (
            v_account.id, v_member.venue_id, p_player_account_id, 'purchase_stamp', 1,
            v_account.stamp_balance, v_account.stamp_balance + 1, v_settings.stamp_goal,
            v_settings.reward_description, p_idempotency_key, v_reference,
            v_actor, v_member.id, v_member.role, v_now
        ) returning * into v_event;
    end if;
    -- Receipt uses original event snapshots even if settings/balance changed
    -- before a retry. A later status read should fetch the current balance.
    return jsonb_build_object(
        'ok', true, 'duplicate', v_duplicate, 'event_id', v_event.id,
        'loyalty_account_id', v_event.loyalty_account_id,
        'balance_after', v_event.balance_after, 'stamp_goal', v_event.stamp_goal,
        'reward_ready', v_event.balance_after >= v_event.stamp_goal
    );
end;
$$;
revoke all on function public.award_loyalty_purchase_stamp(uuid, uuid, uuid, text)
from public, anon, authenticated, service_role;
grant execute on function public.award_loyalty_purchase_stamp(uuid, uuid, uuid, text)
to authenticated;
