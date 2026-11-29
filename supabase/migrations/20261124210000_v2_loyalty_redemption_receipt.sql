-- Refresh the cashier from DB state inside the existing redemption transaction.
-- A consumed code cannot be previewed again. Only the validated redemption RPC
-- may return this snapshot; it remains unusable for a second financial action.
alter function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text)
    rename to redeem_loyalty_reward_with_code_base_internal;
revoke all on function public.redeem_loyalty_reward_with_code_base_internal(uuid,text,uuid,uuid,text)
    from public,anon,authenticated,service_role;

create function public.redeem_loyalty_reward_with_code(
    p_venue_member_id uuid,p_code_hash text,p_reward_id uuid,
    p_idempotency_key uuid,p_redemption_reference text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
    v_result jsonb;
    v_redemption public.loyalty_reward_redemptions;
    v_settings public.venue_loyalty_settings;
    v_balance bigint;
    v_name text;
    v_expires timestamptz;
begin
    -- Keeps owner, code TTL/session, package, tenant, atomic consumption and
    -- idempotency checks unchanged. Its module lock remains held until commit.
    v_result := public.redeem_loyalty_reward_with_code_base_internal(
        p_venue_member_id,p_code_hash,p_reward_id,p_idempotency_key,p_redemption_reference);
    select * into v_redemption from public.loyalty_reward_redemptions
        where id=(v_result->>'redemptionId')::uuid;
    if not found then raise exception 'loyalty-reward-not-found'; end if;
    select * into v_settings from public.venue_loyalty_settings
        where venue_id=v_redemption.venue_id for share;
    if not found then raise exception 'loyalty-settings-unavailable'; end if;
    select stamp_balance into v_balance from public.loyalty_accounts
        where id=v_redemption.loyalty_account_id for share;
    select display_name into v_name from public.player_accounts where id=v_redemption.player_account_id;
    select expires_at into v_expires from public.loyalty_customer_codes
        where code_hash=p_code_hash and venue_id=v_redemption.venue_id
          and player_account_id=v_redemption.player_account_id and consumed_redemption_id=v_redemption.id;
    if v_balance is null or v_expires is null then raise exception 'loyalty-code-invalid'; end if;
    return v_result || jsonb_build_object('customer',jsonb_build_object(
        'ok',true,'customerName',coalesce(v_name,'Misafir'),
        'campaignModel',v_settings.campaign_model,'stampGoal',v_settings.stamp_goal,
        'balance',v_balance,'expiresAt',v_expires
    ) || public.loyalty_reward_summary(v_redemption.loyalty_account_id));
end;
$$;
revoke all on function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text)
    from public,anon,service_role;
grant execute on function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text) to authenticated;
