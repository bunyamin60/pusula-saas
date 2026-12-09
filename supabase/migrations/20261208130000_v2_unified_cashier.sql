-- Reuse the tenant-scoped six-digit code and its attempt counter. Keep award
-- and redemption records in the existing loyalty and game ledgers.
alter table public.loyalty_customer_codes add column consumed_game_redemption_id uuid
    references public.weekly_prize_redemptions(id) on delete restrict;
alter table public.loyalty_customer_codes drop constraint loyalty_customer_codes_consumption_check;
alter table public.loyalty_customer_codes add constraint loyalty_customer_codes_consumption_check check (
    (consumed_at is null and consumed_idempotency_key is null
        and num_nonnulls(consumed_event_id,consumed_redemption_id,consumed_game_redemption_id)=0)
    or (consumed_at is not null and consumed_idempotency_key is not null
        and num_nonnulls(consumed_event_id,consumed_redemption_id,consumed_game_redemption_id)=1)
);
create unique index cashier_game_redemption_once on public.loyalty_customer_codes(consumed_game_redemption_id)
    where consumed_game_redemption_id is not null;

CREATE OR REPLACE FUNCTION public.issue_loyalty_customer_code(p_guest_id uuid, p_venue_slug text, p_code_hash text, p_player_session_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    if v_package not in ('games','loyalty') then raise exception 'loyalty-module-disabled'; end if;
    if exists (select 1 from public.loyalty_customer_codes where guest_id=p_guest_id
        and venue_id=v_venue and created_at > clock_timestamp()-interval '10 seconds') then
        raise exception 'loyalty-code-throttled';
    end if;
    v_now := clock_timestamp();
    update public.loyalty_customer_codes set invalidated_at=v_now where venue_id=v_venue and consumed_at is null and invalidated_at is null and expires_at<=v_now;
    if exists(select 1 from public.loyalty_customer_codes where venue_id=v_venue and code_hash=p_code_hash and consumed_at is null and invalidated_at is null) then raise exception 'loyalty-code-collision'; end if;
    update public.loyalty_customer_codes set invalidated_at=v_now
     where guest_id=p_guest_id and venue_id=v_venue and consumed_at is null and invalidated_at is null;
    insert into public.loyalty_customer_codes(code_hash,guest_id,player_account_id,venue_id,player_session_id,created_at,expires_at)
    values(p_code_hash,p_guest_id,v_player,v_venue,p_player_session_id,v_now,v_now+interval '3 minutes');
    return jsonb_build_object('ok',true,'expires_at',v_now+interval '3 minutes');
end;
$function$;

create function public.cashier_customer_summary(
    customer_code public.loyalty_customer_codes, modules public.venue_module_settings
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
    account public.loyalty_accounts;
    loyalty_settings public.venue_loyalty_settings;
    loyalty jsonb;
    game_rewards jsonb := '[]'::jsonb;
    customer_name text;
begin
    select display_name into customer_name from public.player_accounts where id=customer_code.player_account_id;
    if modules.package='loyalty' or (modules.package='games' and modules.loyalty_enabled) then
        select * into loyalty_settings from public.venue_loyalty_settings where venue_id=customer_code.venue_id for share;
        if found then
            select * into account from public.loyalty_accounts
            where venue_id=customer_code.venue_id and player_account_id=customer_code.player_account_id;
            loyalty:=jsonb_build_object('balance',coalesce(account.stamp_balance,0),
                'stampGoal',loyalty_settings.stamp_goal,'campaignModel',loyalty_settings.campaign_model)
                ||public.loyalty_reward_summary(account.id);
        end if;
    end if;
    if modules.package='games' then
        select coalesce(jsonb_agg(jsonb_build_object(
            'id',p.id,'scope',p.scope,'description',p.description,'prizeKind',p.prize_kind,
            'discountPercent',p.discount_percent,'validUntil',p.valid_until) order by p.earned_at,p.id),'[]'::jsonb)
        into game_rewards from public.weekly_prizes p
        where p.venue_id=customer_code.venue_id and p.player_account_id=customer_code.player_account_id
           and (p.valid_until is null or p.valid_until>clock_timestamp())
           and not exists(select 1 from public.weekly_prize_redemptions r where r.prize_id=p.id);
    end if;
    return jsonb_build_object('matchId',customer_code.id,'customerName',coalesce(customer_name,'Misafir'),
        'expiresAt',customer_code.expires_at,'loyalty',loyalty,'gameRewards',game_rewards,
        'loyaltySettingsMissing',(modules.package='loyalty' or (modules.package='games' and modules.loyalty_enabled)) and loyalty is null);
end $$;

create function public.process_cashier_customer_code(
    p_member uuid,p_hash text,p_action text,p_match uuid default null,p_key uuid default null,
    p_reward uuid default null,p_count integer default null,p_model text default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
    venue uuid;
    code public.loyalty_customer_codes;
    modules public.venue_module_settings;
    rate_now timestamptz := clock_timestamp();
    attempts integer;
    response jsonb;
    bridge_hash text;
    is_retry boolean;
begin
    select vm.venue_id into venue from public.venue_members vm join public.venues v on v.id=vm.venue_id
    where vm.id=p_member and vm.user_id=auth.uid() and vm.role='owner' and v.is_active;
    if venue is null then raise exception 'loyalty-owner-required'; end if;

    -- Share the existing 30/minute, per-owner-membership limit with rollout
    -- endpoints. Count failed attempts outside the rollback scope.
    insert into public.loyalty_code_attempts(member_id,window_start,attempts) values(p_member,rate_now,1)
    on conflict(member_id) do update set
        attempts=case when loyalty_code_attempts.window_start<=rate_now-interval '1 minute' then 1
                      else least(loyalty_code_attempts.attempts,31)+1 end,
        window_start=case when loyalty_code_attempts.window_start<=rate_now-interval '1 minute' then rate_now
                          else loyalty_code_attempts.window_start end
    returning loyalty_code_attempts.attempts into attempts;
    if attempts>30 then return jsonb_build_object('ok',false,'reason','loyalty-code-attempt-limit'); end if;

    begin
        if p_hash is null or p_hash!~'^[0-9a-f]{64}$' or p_action is null
           or p_action not in ('preview','stamp','loyalty-reward','game-reward')
           or (p_action<>'preview' and (p_match is null or p_key is null))
           or (p_action in ('loyalty-reward','game-reward') and p_reward is null)
           or (p_action='stamp' and (p_count is null or p_count not between 1 and 20
                 or p_model is null or p_model not in ('PER_ITEM','PER_PURCHASE')))
        then raise exception 'loyalty-invalid-request'; end if;

        select * into code from public.loyalty_customer_codes
        where venue_id=venue and code_hash=p_hash and (p_match is null or id=p_match)
        order by (consumed_at is null and invalidated_at is null and expires_at>clock_timestamp()) desc,created_at desc,id desc limit 1;
        if not found then raise exception 'loyalty-code-invalid'; end if;
        perform pg_advisory_xact_lock(hashtextextended(code.guest_id::text,0));
        select * into code from public.loyalty_customer_codes where id=code.id for update;
        is_retry:=code.consumed_at is not null;
        if is_retry then
            if p_action='preview' or code.consumed_idempotency_key is distinct from p_key
               or (p_action='stamp' and code.consumed_event_id is null)
               or (p_action='loyalty-reward' and code.consumed_redemption_id is null)
               or (p_action='game-reward' and code.consumed_game_redemption_id is null)
            then raise exception 'loyalty-code-used'; end if;
        else
            if code.invalidated_at is not null or code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
            perform public.lock_loyalty_code_customer(code.guest_id,code.player_account_id,venue,code.player_session_id);
        end if;
        perform 1 from public.venue_members vm join public.venues v on v.id=vm.venue_id
        where vm.id=p_member and vm.venue_id=venue and vm.user_id=auth.uid() and vm.role='owner' and v.is_active
        for share of vm,v;
        if not found then raise exception 'loyalty-owner-required'; end if;
        -- Loyalty mutations already take this same lock. Game and preview
        -- operations need only a shared lock on current package rights.
        if p_action in ('stamp','loyalty-reward') then
            select * into modules from public.venue_module_settings where venue_id=venue for update;
        else
            select * into modules from public.venue_module_settings where venue_id=venue for share;
        end if;
        if modules.venue_id is null then raise exception 'module-settings-unavailable'; end if;
        if modules.package not in ('games','loyalty') then raise exception 'loyalty-module-disabled'; end if;
        if not is_retry and code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;

        if p_action='preview' then
            return jsonb_build_object('ok',true,'customer',public.cashier_customer_summary(code,modules));
        elsif p_action='stamp' then
            response:=public.award_loyalty_stamp_with_code_limited_internal(
                p_member,p_hash,p_key,'purchase:'||p_key::text,p_count,p_model);
        elsif p_action='loyalty-reward' then
            response:=public.redeem_loyalty_reward_with_code_limited_internal(
                p_member,p_hash,p_reward,p_key,'redemption:'||p_key::text);
        else
            if modules.package<>'games' then raise exception 'weekly-games-required'; end if;
            -- The private bridge binds the existing game redemption to the
            -- selected right and the exact cashier code, with the original TTL.
            -- It is created and consumed in this transaction and never exposed.
            bridge_hash:=encode(sha256(convert_to('cashier-game:'||code.id::text,'UTF8')),'hex');
            if is_retry then
                perform 1 from public.weekly_prize_redemptions
                where id=code.consumed_game_redemption_id and prize_id=p_reward
                  and venue_id=venue and actor_user_id=auth.uid() and code_hash=bridge_hash;
                if not found then raise exception 'loyalty-idempotency-conflict'; end if;
            else
                perform 1 from public.weekly_prizes p join public.player_accounts a on a.id=p.player_account_id
                where p.id=p_reward and p.venue_id=venue and p.player_account_id=code.player_account_id
                  and a.auth_user_id is distinct from auth.uid() for update of p;
                if not found then raise exception 'loyalty-reward-not-found'; end if;
                insert into public.weekly_prize_codes(code_hash,prize_id,guest_id,player_session_id,created_at,expires_at)
                values(bridge_hash,p_reward,code.guest_id,code.player_session_id,code.expires_at-interval '3 minutes',code.expires_at);
            end if;
            response:=public.redeem_weekly_prize_code(p_member,bridge_hash,p_key);
            if not is_retry then
                if code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
                update public.loyalty_customer_codes set consumed_at=clock_timestamp(),
                    consumed_game_redemption_id=(response->>'redemptionId')::uuid,consumed_idempotency_key=p_key
                where id=code.id;
            end if;
        end if;
        if response->>'ok' is distinct from 'true' then
            raise exception using message=coalesce(response->>'reason','loyalty-purchase-failed');
        end if;
        -- Recheck the exact matched row. Legacy operations internally look
        -- up by hash and must never consume another issuance of that number.
        if not exists(select 1 from public.loyalty_customer_codes where id=code.id and consumed_idempotency_key=p_key) then
            raise exception 'loyalty-idempotency-conflict';
        end if;
        return response||jsonb_build_object('customer',public.cashier_customer_summary(code,modules),'action',p_action);
    exception when sqlstate 'P0001' then
        return jsonb_build_object('ok',false,'reason',sqlerrm);
    end;
end $$;

revoke all on function public.cashier_customer_summary(public.loyalty_customer_codes,public.venue_module_settings)
    from public,anon,authenticated,service_role;
revoke all on function public.process_cashier_customer_code(uuid,text,text,uuid,uuid,uuid,integer,text)
    from public,anon,authenticated,service_role;
grant execute on function public.process_cashier_customer_code(uuid,text,text,uuid,uuid,uuid,integer,text) to authenticated;
