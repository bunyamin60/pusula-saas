-- Follow-up only; preserves the original ledger migration and historical
-- one-stamp purchases as PER_PURCHASE. No POS/payment validation is implied.
alter table public.venue_loyalty_settings
    add column campaign_model text not null default 'PER_PURCHASE'
        check (campaign_model in ('PER_ITEM', 'PER_PURCHASE'));
grant update (campaign_model) on public.venue_loyalty_settings to authenticated;

-- Purchase-only snapshots. Defaults represent historical one-stamp purchases;
-- any future redemption writer should explicitly use NULL for these fields.
alter table public.loyalty_stamp_events
    add column campaign_model text default 'PER_PURCHASE'
        check (campaign_model in ('PER_ITEM', 'PER_PURCHASE')),
    add column eligible_item_count integer default 1 check (eligible_item_count between 1 and 20),
    add column quantity_source text default 'owner_declared' check (quantity_source = 'owner_declared');

alter table public.loyalty_stamp_events drop constraint loyalty_stamp_events_check1;
alter table public.loyalty_stamp_events add constraint loyalty_stamp_events_model_delta_check check (
    (event_type = 'purchase_stamp' and redemption_id is null
        and campaign_model is not null and eligible_item_count is not null and quantity_source is not null
        and ((campaign_model = 'PER_PURCHASE' and stamp_delta = 1)
          or (campaign_model = 'PER_ITEM' and stamp_delta = eligible_item_count)))
    or (event_type = 'reward_redemption' and stamp_delta = -stamp_goal and redemption_id is not null)
);
comment on column public.loyalty_stamp_events.eligible_item_count is
    'Owner-declared eligible items, range-validated by the server/DB. Not verified against a receipt or POS.';

-- Remove the old overload rather than leaving a second earning path.
-- Default 1 retains compatibility with existing one-item RPC callers.
drop function public.award_loyalty_purchase_stamp(uuid, uuid, uuid, text);
create function public.award_loyalty_purchase_stamp(
    p_venue_member_id uuid,
    p_player_account_id uuid,
    p_idempotency_key uuid,
    p_purchase_reference text,
    p_eligible_item_count integer default 1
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
    v_delta integer;
    v_now timestamptz;
begin
    if v_actor is null then
        raise exception using errcode = 'P0001', message = 'loyalty-auth-required';
    end if;
    if p_venue_member_id is null or p_player_account_id is null or p_idempotency_key is null
       or v_reference is null or length(v_reference) not between 1 and 120 then
        raise exception using errcode = 'P0001', message = 'loyalty-invalid-request';
    end if;
    -- Same bound as MAX_LOYALTY_ITEMS_PER_PURCHASE in lib/loyaltyPurchase.ts.
    if p_eligible_item_count is null or p_eligible_item_count not between 1 and 20 then
        raise exception using errcode = 'P0001', message = 'loyalty-invalid-quantity';
    end if;

    select * into v_member from public.venue_members
     where id = p_venue_member_id and user_id = v_actor for share;
    if not found or v_member.role <> 'owner' then
        raise exception using errcode = 'P0001', message = 'loyalty-owner-required';
    end if;
    select is_active into v_active from public.venues where id = v_member.venue_id for share;
    if not found or not v_active then
        raise exception using errcode = 'P0001', message = 'loyalty-venue-inactive';
    end if;
    -- Preserve per-venue serialization, including package opt-out/downgrade.
    select * into v_modules from public.venue_module_settings
     where venue_id = v_member.venue_id for update;
    if not found then
        raise exception using errcode = 'P0001', message = 'module-settings-unavailable';
    end if;
    if not (v_modules.package = 'loyalty'
        or (v_modules.package = 'games' and v_modules.loyalty_enabled)) then
        raise exception using errcode = 'P0001', message = 'loyalty-module-disabled';
    end if;
    -- The model and goal are locked server settings, never client claims.
    select * into v_settings from public.venue_loyalty_settings
     where venue_id = v_member.venue_id for share;
    if not found or v_settings.campaign_model not in ('PER_ITEM', 'PER_PURCHASE') then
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
        or v_event.transaction_reference <> v_reference or v_event.event_type <> 'purchase_stamp'
        or v_event.eligible_item_count is distinct from p_eligible_item_count) then
        raise exception using errcode = 'P0001', message = 'loyalty-idempotency-conflict';
    end if;
    if v_event.id is null then
        select * into v_event from public.loyalty_stamp_events
         where venue_id = v_member.venue_id and event_type = 'purchase_stamp'
           and transaction_reference = v_reference;
        if found and (v_event.player_account_id <> p_player_account_id
            or v_event.eligible_item_count is distinct from p_eligible_item_count) then
            raise exception using errcode = 'P0001', message = 'loyalty-purchase-conflict';
        end if;
    end if;
    if v_event.id is not null then
        v_duplicate := true;
    else
        v_delta := case v_settings.campaign_model
            when 'PER_ITEM' then p_eligible_item_count else 1 end;
        insert into public.loyalty_accounts(venue_id, player_account_id)
        values (v_member.venue_id, p_player_account_id)
        on conflict (venue_id, player_account_id) do nothing;
        select * into v_account from public.loyalty_accounts
         where venue_id = v_member.venue_id and player_account_id = p_player_account_id for update;
        v_now := clock_timestamp();
        update public.loyalty_accounts
           set stamp_balance = stamp_balance + v_delta,
               lifetime_stamps_earned = lifetime_stamps_earned + v_delta, updated_at = v_now
         where id = v_account.id;
        insert into public.loyalty_stamp_events (
            loyalty_account_id, venue_id, player_account_id, event_type, stamp_delta,
            balance_before, balance_after, stamp_goal, reward_description, idempotency_key,
            transaction_reference, actor_user_id, actor_member_id, actor_role, created_at,
            campaign_model, eligible_item_count, quantity_source
        ) values (
            v_account.id, v_member.venue_id, p_player_account_id, 'purchase_stamp', v_delta,
            v_account.stamp_balance, v_account.stamp_balance + v_delta, v_settings.stamp_goal,
            v_settings.reward_description, p_idempotency_key, v_reference,
            v_actor, v_member.id, v_member.role, v_now,
            v_settings.campaign_model, p_eligible_item_count, 'owner_declared'
        ) returning * into v_event;
    end if;
    -- Retries return original model/quantity/delta, even after a campaign edit.
    return jsonb_build_object(
        'ok', true, 'duplicate', v_duplicate, 'event_id', v_event.id,
        'loyalty_account_id', v_event.loyalty_account_id,
        'balance_after', v_event.balance_after, 'stamp_goal', v_event.stamp_goal,
        'reward_ready', v_event.balance_after >= v_event.stamp_goal,
        'stamps_awarded', v_event.stamp_delta, 'campaign_model', v_event.campaign_model,
        'eligible_item_count', v_event.eligible_item_count, 'quantity_source', v_event.quantity_source
    );
end;
$$;
revoke all on function public.award_loyalty_purchase_stamp(uuid, uuid, uuid, text, integer)
from public, anon, authenticated, service_role;
grant execute on function public.award_loyalty_purchase_stamp(uuid, uuid, uuid, text, integer)
to authenticated;
