-- Short-lived, opaque customer presentation codes. No new identity system.
create table public.loyalty_customer_codes (
    id uuid primary key default gen_random_uuid(),
    code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
    guest_id uuid not null references public.guest_sessions(id) on delete restrict,
    player_account_id uuid not null references public.player_accounts(id) on delete restrict,
    venue_id uuid not null references public.venues(id) on delete restrict,
    player_session_id uuid references public.player_auth_sessions(id) on delete restrict,
    created_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null,
    invalidated_at timestamptz,
    consumed_at timestamptz,
    consumed_event_id uuid references public.loyalty_stamp_events(id) on delete restrict,
    consumed_idempotency_key uuid,
    check (expires_at > created_at and expires_at <= created_at + interval '3 minutes'),
    check ((consumed_at is null and consumed_event_id is null and consumed_idempotency_key is null)
        or (consumed_at is not null and consumed_event_id is not null and consumed_idempotency_key is not null))
);
create unique index loyalty_customer_codes_live_guest_idx
on public.loyalty_customer_codes(guest_id, venue_id)
where consumed_at is null and invalidated_at is null;
alter table public.loyalty_customer_codes enable row level security;
revoke all on public.loyalty_customer_codes from public, anon, authenticated, service_role;

-- Guest first, matching QR/logout/game lock order. No geolocation is fabricated
-- or changed: shopping loyalty uses owner-confirmed purchases, not game trust.
create function public.lock_loyalty_code_customer(
    p_guest uuid, p_player uuid, p_venue uuid, p_player_session uuid
) returns void language plpgsql security definer set search_path = '' as $$
declare v_auth uuid;
begin
    perform pg_advisory_xact_lock(hashtextextended(p_guest::text, 0));
    perform 1 from public.guest_sessions where id = p_guest for update;
    if not found then raise exception 'loyalty-code-invalid'; end if;
    perform 1 from public.player_account_guests
     where guest_id = p_guest and player_account_id = p_player for share;
    if not found then raise exception 'loyalty-code-invalid'; end if;
    perform 1 from public.guest_table_sessions gts
      join public.venue_tables vt on vt.id = gts.venue_table_id
     where gts.guest_id = p_guest and gts.status = 'active'
       and gts.last_seen_at >= clock_timestamp() - interval '2 minutes'
       and vt.venue_id = p_venue and vt.is_active for share of gts, vt;
    if not found then raise exception 'loyalty-code-session-required'; end if;
    select auth_user_id into v_auth from public.player_accounts where id = p_player for share;
    if not found then raise exception 'loyalty-code-invalid'; end if;
    if v_auth is not null then
        perform 1 from public.player_auth_sessions
         where id = p_player_session and player_account_id = p_player
           and revoked_at is null and expires_at > clock_timestamp() for share;
        if not found then raise exception 'loyalty-player-session-required'; end if;
    end if;
end;
$$;
revoke all on function public.lock_loyalty_code_customer(uuid,uuid,uuid,uuid)
from public, anon, authenticated, service_role;

create function public.issue_loyalty_customer_code(
    p_guest_id uuid, p_venue_slug text, p_code_hash text, p_player_session_id uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_player uuid; v_venue uuid; v_package text; v_enabled boolean; v_now timestamptz;
begin
    if p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' then raise exception 'loyalty-code-invalid'; end if;
    select id into v_venue from public.venues where slug = p_venue_slug;
    select player_account_id into v_player from public.player_account_guests where guest_id = p_guest_id;
    if v_player is null or v_venue is null then raise exception 'loyalty-code-invalid'; end if;
    perform public.lock_loyalty_code_customer(p_guest_id,v_player,v_venue,p_player_session_id);
    perform 1 from public.venues where id = v_venue and is_active for share;
    if not found then raise exception 'loyalty-venue-inactive'; end if;
    select package,loyalty_enabled into v_package,v_enabled from public.venue_module_settings
     where venue_id = v_venue for update;
    if not found then raise exception 'module-settings-unavailable'; end if;
    if not (v_package='loyalty' or (v_package='games' and v_enabled)) then raise exception 'loyalty-module-disabled'; end if;
    perform 1 from public.venue_loyalty_settings where venue_id=v_venue for share;
    if not found then raise exception 'loyalty-settings-unavailable'; end if;
    if exists (select 1 from public.loyalty_customer_codes where guest_id=p_guest_id
        and venue_id=v_venue and created_at > clock_timestamp()-interval '10 seconds') then
        raise exception 'loyalty-code-throttled';
    end if;
    v_now := clock_timestamp();
    update public.loyalty_customer_codes set invalidated_at=v_now
     where guest_id=p_guest_id and venue_id=v_venue and consumed_at is null and invalidated_at is null;
    insert into public.loyalty_customer_codes(code_hash,guest_id,player_account_id,venue_id,player_session_id,created_at,expires_at)
    values(p_code_hash,p_guest_id,v_player,v_venue,p_player_session_id,v_now,v_now+interval '3 minutes');
    return jsonb_build_object('ok',true,'expires_at',v_now+interval '3 minutes');
end;
$$;
revoke all on function public.issue_loyalty_customer_code(uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.issue_loyalty_customer_code(uuid,text,text,uuid) to service_role;

create function public.preview_loyalty_customer_code(p_venue_member_id uuid,p_code_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_venue uuid; v_code public.loyalty_customer_codes; v_settings public.venue_loyalty_settings; v_name text; v_balance bigint;
begin
    select vm.venue_id into v_venue from public.venue_members vm join public.venues v on v.id=vm.venue_id
     where vm.id=p_venue_member_id and vm.user_id=auth.uid() and vm.role='owner' and v.is_active;
    if v_venue is null then raise exception 'loyalty-owner-required'; end if;
    if not exists (select 1 from public.venue_module_settings where venue_id=v_venue
        and (package='loyalty' or (package='games' and loyalty_enabled))) then raise exception 'loyalty-module-disabled'; end if;
    select * into v_code from public.loyalty_customer_codes where venue_id=v_venue and code_hash=p_code_hash;
    if not found or v_code.invalidated_at is not null or v_code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
    if v_code.consumed_at is not null then raise exception 'loyalty-code-used'; end if;
    perform public.lock_loyalty_code_customer(v_code.guest_id,v_code.player_account_id,v_venue,v_code.player_session_id);
    select * into v_settings from public.venue_loyalty_settings where venue_id=v_venue;
    if not found then raise exception 'loyalty-settings-unavailable'; end if;
    -- Recheck after any contended guest lock.
    select * into v_code from public.loyalty_customer_codes where id=v_code.id;
    if v_code.invalidated_at is not null or v_code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
    if v_code.consumed_at is not null then raise exception 'loyalty-code-used'; end if;
    select display_name into v_name from public.player_accounts where id=v_code.player_account_id;
    select stamp_balance into v_balance from public.loyalty_accounts where venue_id=v_venue and player_account_id=v_code.player_account_id;
    return jsonb_build_object('ok',true,'customerName',coalesce(v_name,'Misafir'),
        'campaignModel',v_settings.campaign_model,'stampGoal',v_settings.stamp_goal,
        'balance',coalesce(v_balance,0),'expiresAt',v_code.expires_at);
end;
$$;
revoke all on function public.preview_loyalty_customer_code(uuid,text) from public,anon,service_role;
grant execute on function public.preview_loyalty_customer_code(uuid,text) to authenticated;

-- Account-ID earning is now private. The only merchant earning entry point
-- resolves the recipient from an issued code and consumes it atomically.
revoke all on function public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text,integer)
from public,anon,authenticated,service_role;
create function public.award_loyalty_stamp_with_code(
    p_venue_member_id uuid,p_code_hash text,p_idempotency_key uuid,p_purchase_reference text,
    p_eligible_item_count integer,p_expected_campaign_model text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_venue uuid; v_code public.loyalty_customer_codes; v_result jsonb; v_model text;
begin
    select venue_id into v_venue from public.venue_members
     where id=p_venue_member_id and user_id=auth.uid() and role='owner';
    if v_venue is null then raise exception 'loyalty-owner-required'; end if;
    select * into v_code from public.loyalty_customer_codes where venue_id=v_venue and code_hash=p_code_hash;
    if not found then raise exception 'loyalty-code-invalid'; end if;
    -- Serialize with issuance, logout, QR transitions and recovery before code
    -- row locking. No token is consumed by preview, failed grants or rollback.
    perform pg_advisory_xact_lock(hashtextextended(v_code.guest_id::text,0));
    perform 1 from public.guest_sessions where id=v_code.guest_id for update;
    select * into v_code from public.loyalty_customer_codes where id=v_code.id for update;
    if v_code.consumed_at is not null then
        if v_code.consumed_idempotency_key is distinct from p_idempotency_key then raise exception 'loyalty-code-used'; end if;
        -- Exact receipt recovery is safe even after TTL/logout: this branch
        -- can only replay the already committed event, never create a new one.
        perform 1 from public.loyalty_stamp_events where id=v_code.consumed_event_id
          and venue_id=v_venue and player_account_id=v_code.player_account_id
          and transaction_reference=btrim(p_purchase_reference) and eligible_item_count=p_eligible_item_count;
        if not found then raise exception 'loyalty-idempotency-conflict'; end if;
    else
        if v_code.invalidated_at is not null or v_code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
        perform public.lock_loyalty_code_customer(v_code.guest_id,v_code.player_account_id,v_venue,v_code.player_session_id);
        -- Same lock order as the private ledger RPC; current settings must
        -- still match what the owner explicitly reviewed.
        perform 1 from public.venue_members where id=p_venue_member_id for share;
        perform 1 from public.venues where id=v_venue for share;
        perform 1 from public.venue_module_settings where venue_id=v_venue for update;
        select campaign_model into v_model from public.venue_loyalty_settings where venue_id=v_venue for share;
        if v_model is null then raise exception 'loyalty-settings-unavailable'; end if;
        if p_expected_campaign_model is null or v_model<>p_expected_campaign_model then raise exception 'loyalty-campaign-changed'; end if;
        if v_code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
    end if;
    v_result := public.award_loyalty_purchase_stamp(p_venue_member_id,v_code.player_account_id,
        p_idempotency_key,p_purchase_reference,p_eligible_item_count);
    -- Account contention can outlast TTL; this exception rolls the award back.
    if v_code.consumed_at is null then
        perform public.lock_loyalty_code_customer(v_code.guest_id,v_code.player_account_id,v_venue,v_code.player_session_id);
        if v_code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
    end if;
    update public.loyalty_customer_codes set consumed_at=coalesce(consumed_at,clock_timestamp()),
        consumed_event_id=(v_result->>'event_id')::uuid,consumed_idempotency_key=p_idempotency_key where id=v_code.id;
    return v_result;
end;
$$;
revoke all on function public.award_loyalty_stamp_with_code(uuid,text,uuid,text,integer,text) from public,anon,service_role;
grant execute on function public.award_loyalty_stamp_with_code(uuid,text,uuid,text,integer,text) to authenticated;
