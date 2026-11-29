-- Six-digit codes: active tenant-scoped uniqueness, retained audit/replay history.
alter table public.loyalty_customer_codes drop constraint loyalty_customer_codes_code_hash_key;
create unique index loyalty_customer_codes_active_hash_idx on public.loyalty_customer_codes(venue_id,code_hash)
where invalidated_at is null and consumed_at is null;
create table public.loyalty_code_attempts (
 member_id uuid primary key references public.venue_members(id) on delete cascade,
 window_start timestamptz not null, attempts integer not null check(attempts>0)
);
alter table public.loyalty_code_attempts enable row level security;
revoke all on public.loyalty_code_attempts from public,anon,authenticated,service_role;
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
    if not (v_package='loyalty' or (v_package='games' and v_enabled)) then raise exception 'loyalty-module-disabled'; end if;
    perform 1 from public.venue_loyalty_settings where venue_id=v_venue for share;
    if not found then raise exception 'loyalty-settings-unavailable'; end if;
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

CREATE OR REPLACE FUNCTION public.preview_loyalty_customer_code_base_internal(p_venue_member_id uuid, p_code_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_venue uuid; v_code public.loyalty_customer_codes; v_settings public.venue_loyalty_settings; v_name text; v_balance bigint;
begin
    select vm.venue_id into v_venue from public.venue_members vm join public.venues v on v.id=vm.venue_id
     where vm.id=p_venue_member_id and vm.user_id=auth.uid() and vm.role='owner' and v.is_active;
    if v_venue is null then raise exception 'loyalty-owner-required'; end if;
    if not exists (select 1 from public.venue_module_settings where venue_id=v_venue
        and (package='loyalty' or (package='games' and loyalty_enabled))) then raise exception 'loyalty-module-disabled'; end if;
    select * into v_code from public.loyalty_customer_codes where venue_id=v_venue and code_hash=p_code_hash order by (consumed_at is null and invalidated_at is null and expires_at>clock_timestamp()) desc, created_at desc limit 1;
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
$function$;

CREATE OR REPLACE FUNCTION public.award_loyalty_stamp_with_code(p_venue_member_id uuid, p_code_hash text, p_idempotency_key uuid, p_purchase_reference text, p_eligible_item_count integer, p_expected_campaign_model text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_venue uuid; v_code public.loyalty_customer_codes; v_result jsonb; v_model text;
begin
    select venue_id into v_venue from public.venue_members
     where id=p_venue_member_id and user_id=auth.uid() and role='owner';
    if v_venue is null then raise exception 'loyalty-owner-required'; end if;
    select * into v_code from public.loyalty_customer_codes where venue_id=v_venue and code_hash=p_code_hash order by coalesce(consumed_idempotency_key=p_idempotency_key,false) desc, (consumed_at is null and invalidated_at is null and expires_at>clock_timestamp()) desc, created_at desc limit 1;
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
$function$;

CREATE OR REPLACE FUNCTION public.redeem_loyalty_reward_with_code_base_internal(p_venue_member_id uuid, p_code_hash text, p_reward_id uuid, p_idempotency_key uuid, p_redemption_reference text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_member public.venue_members; v_code public.loyalty_customer_codes; v_modules public.venue_module_settings;
    v_reward public.loyalty_rewards; v_redemption public.loyalty_reward_redemptions;
    v_reference text:=btrim(p_redemption_reference); v_duplicate boolean:=false; v_player_auth uuid;
begin
    select * into v_member from public.venue_members where id=p_venue_member_id and user_id=auth.uid();
    if not found or v_member.role<>'owner' then raise exception 'loyalty-owner-required'; end if;
    if p_reward_id is null or p_idempotency_key is null or v_reference is null
       or length(v_reference) not between 1 and 120 then raise exception 'loyalty-invalid-redemption'; end if;
    select * into v_code from public.loyalty_customer_codes where venue_id=v_member.venue_id and code_hash=p_code_hash order by coalesce(consumed_idempotency_key=p_idempotency_key,false) desc, (consumed_at is null and invalidated_at is null and expires_at>clock_timestamp()) desc, created_at desc limit 1;
    if not found then raise exception 'loyalty-code-invalid'; end if;
    perform pg_advisory_xact_lock(hashtextextended(v_code.guest_id::text,0));
    perform 1 from public.guest_sessions where id=v_code.guest_id for update;
    select * into v_code from public.loyalty_customer_codes where id=v_code.id for update;
    if v_code.consumed_at is not null then
        if v_code.consumed_redemption_id is null or v_code.consumed_idempotency_key is distinct from p_idempotency_key then raise exception 'loyalty-code-used'; end if;
        perform 1 from public.loyalty_reward_redemptions where id=v_code.consumed_redemption_id
          and reward_id=p_reward_id and redemption_reference=v_reference;
        if not found then raise exception 'loyalty-idempotency-conflict'; end if;
    else
        if v_code.invalidated_at is not null or v_code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
        perform public.lock_loyalty_code_customer(v_code.guest_id,v_code.player_account_id,v_code.venue_id,v_code.player_session_id);
    end if;
    select * into v_member from public.venue_members where id=p_venue_member_id and user_id=auth.uid() for share;
    if not found or v_member.role<>'owner' then raise exception 'loyalty-owner-required'; end if;
    if v_member.venue_id<>v_code.venue_id then raise exception 'loyalty-code-invalid'; end if;
    perform 1 from public.venues where id=v_member.venue_id and is_active for share;
    if not found then raise exception 'loyalty-venue-inactive'; end if;
    select * into v_modules from public.venue_module_settings where venue_id=v_member.venue_id for update;
    if not found then raise exception 'module-settings-unavailable'; end if;
    if not(v_modules.package='loyalty' or (v_modules.package='games' and v_modules.loyalty_enabled)) then raise exception 'loyalty-module-disabled'; end if;
    select * into v_reward from public.loyalty_rewards where id=p_reward_id and venue_id=v_member.venue_id
      and player_account_id=v_code.player_account_id for share;
    if not found then raise exception 'loyalty-reward-not-found'; end if;
    select auth_user_id into v_player_auth from public.player_accounts where id=v_reward.player_account_id for share;
    if v_player_auth=auth.uid() then raise exception 'loyalty-self-redemption-forbidden'; end if;
    select * into v_redemption from public.loyalty_reward_redemptions where venue_id=v_member.venue_id and idempotency_key=p_idempotency_key;
    if found and (v_redemption.reward_id is distinct from p_reward_id or v_redemption.redemption_reference<>v_reference) then raise exception 'loyalty-idempotency-conflict'; end if;
    if v_redemption.id is null then
        select * into v_redemption from public.loyalty_reward_redemptions where venue_id=v_member.venue_id and redemption_reference=v_reference;
        if found and v_redemption.reward_id is distinct from p_reward_id then raise exception 'loyalty-redemption-conflict'; end if;
    end if;
    if v_redemption.id is not null then v_duplicate:=true;
    else
        if exists(select 1 from public.loyalty_reward_redemptions where reward_id=p_reward_id) then raise exception 'loyalty-reward-already-used'; end if;
        insert into public.loyalty_reward_redemptions(loyalty_account_id,venue_id,player_account_id,stamp_cost,reward_description,
            idempotency_key,redemption_reference,actor_user_id,actor_member_id,actor_role,reward_id)
        values(v_reward.loyalty_account_id,v_reward.venue_id,v_reward.player_account_id,v_reward.stamp_goal,v_reward.reward_description,
            p_idempotency_key,v_reference,v_member.user_id,v_member.id,v_member.role,p_reward_id) returning * into v_redemption;
    end if;
    if v_code.consumed_at is null then
        perform public.lock_loyalty_code_customer(v_code.guest_id,v_code.player_account_id,v_code.venue_id,v_code.player_session_id);
        if v_code.expires_at<=clock_timestamp() then raise exception 'loyalty-code-invalid'; end if;
        update public.loyalty_customer_codes set consumed_at=clock_timestamp(),consumed_redemption_id=v_redemption.id,
            consumed_idempotency_key=p_idempotency_key where id=v_code.id;
    end if;
    return jsonb_build_object('ok',true,'duplicate',v_duplicate,'redemptionId',v_redemption.id,'rewardId',v_reward.id,
        'stampCost',v_redemption.stamp_cost,'rewardDescription',v_redemption.reward_description,'redeemedAt',v_redemption.redeemed_at);
end;
$function$;

CREATE OR REPLACE FUNCTION public.preview_loyalty_customer_code(p_venue_member_id uuid, p_code_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_result jsonb; v_account uuid;
begin
    v_result:=public.preview_loyalty_customer_code_base_internal(p_venue_member_id,p_code_hash);
    select a.id into v_account from public.loyalty_accounts a join public.loyalty_customer_codes c
      on c.venue_id=a.venue_id and c.player_account_id=a.player_account_id join public.venue_members vm on vm.venue_id=c.venue_id where vm.id=p_venue_member_id and vm.user_id=auth.uid() and c.code_hash=p_code_hash and c.consumed_at is null and c.invalidated_at is null and c.expires_at>clock_timestamp() order by c.created_at desc limit 1;
    return v_result||public.loyalty_reward_summary(v_account);
end;
$function$;

alter function public.preview_loyalty_customer_code(uuid,text) rename to preview_loyalty_customer_code_limited_internal;
revoke all on function public.preview_loyalty_customer_code_limited_internal(uuid,text) from public,anon,authenticated,service_role;
create function public.preview_loyalty_customer_code(p_venue_member_id uuid,p_code_hash text) returns jsonb
language plpgsql security definer set search_path='' as $limit$
declare n integer; v_now timestamptz:=clock_timestamp(); result jsonb;
begin
 perform 1 from public.venue_members vm join public.venues v on v.id=vm.venue_id
 where vm.id=p_venue_member_id and vm.user_id=auth.uid() and vm.role='owner' and v.is_active;
 if not found then raise exception 'loyalty-owner-required'; end if;
 insert into public.loyalty_code_attempts(member_id,window_start,attempts) values(p_venue_member_id,v_now,1)
 on conflict(member_id) do update set
 attempts=case when loyalty_code_attempts.window_start<=v_now-interval '1 minute' then 1 else loyalty_code_attempts.attempts+1 end,
 window_start=case when loyalty_code_attempts.window_start<=v_now-interval '1 minute' then v_now else loyalty_code_attempts.window_start end
 returning attempts into n;
 if n>30 then return jsonb_build_object('ok',false,'reason','loyalty-code-attempt-limit'); end if;
 -- Catch application refusals inside a subtransaction so the attempt persists.
 begin
  result:=public.preview_loyalty_customer_code_limited_internal(p_venue_member_id,p_code_hash); return result;
 exception when sqlstate 'P0001' then
  return jsonb_build_object('ok',false,'reason',SQLERRM);
 end;
end;
$limit$;
revoke all on function public.preview_loyalty_customer_code(uuid,text) from public,anon,service_role;
grant execute on function public.preview_loyalty_customer_code(uuid,text) to authenticated;

alter function public.award_loyalty_stamp_with_code(uuid,text,uuid,text,integer,text) rename to award_loyalty_stamp_with_code_limited_internal;
revoke all on function public.award_loyalty_stamp_with_code_limited_internal(uuid,text,uuid,text,integer,text) from public,anon,authenticated,service_role;
create function public.award_loyalty_stamp_with_code(p_venue_member_id uuid,p_code_hash text,p_idempotency_key uuid,p_purchase_reference text,p_eligible_item_count integer,p_expected_campaign_model text) returns jsonb
language plpgsql security definer set search_path='' as $limit$
declare n integer; v_now timestamptz:=clock_timestamp(); result jsonb;
begin
 perform 1 from public.venue_members vm join public.venues v on v.id=vm.venue_id
 where vm.id=p_venue_member_id and vm.user_id=auth.uid() and vm.role='owner' and v.is_active;
 if not found then raise exception 'loyalty-owner-required'; end if;
 insert into public.loyalty_code_attempts(member_id,window_start,attempts) values(p_venue_member_id,v_now,1)
 on conflict(member_id) do update set
 attempts=case when loyalty_code_attempts.window_start<=v_now-interval '1 minute' then 1 else loyalty_code_attempts.attempts+1 end,
 window_start=case when loyalty_code_attempts.window_start<=v_now-interval '1 minute' then v_now else loyalty_code_attempts.window_start end
 returning attempts into n;
 if n>30 then return jsonb_build_object('ok',false,'reason','loyalty-code-attempt-limit'); end if;
 -- Catch application refusals inside a subtransaction so the attempt persists.
 begin
  result:=public.award_loyalty_stamp_with_code_limited_internal(p_venue_member_id,p_code_hash,p_idempotency_key,p_purchase_reference,p_eligible_item_count,p_expected_campaign_model);
  return result||jsonb_build_object('customer',(select jsonb_build_object('ok',true,'customerName',coalesce(p.display_name,'Misafir'),
    'campaignModel',s.campaign_model,'stampGoal',s.stamp_goal,'balance',a.stamp_balance,'expiresAt',c.expires_at)
    ||public.loyalty_reward_summary(a.id)
    from public.loyalty_accounts a join public.player_accounts p on p.id=a.player_account_id
    join public.venue_loyalty_settings s on s.venue_id=a.venue_id
    join public.loyalty_customer_codes c on c.consumed_event_id=(result->>'event_id')::uuid and c.venue_id=a.venue_id
    where a.id=(result->>'loyalty_account_id')::uuid));
 exception when sqlstate 'P0001' then
  return jsonb_build_object('ok',false,'reason',SQLERRM);
 end;
end;
$limit$;
revoke all on function public.award_loyalty_stamp_with_code(uuid,text,uuid,text,integer,text) from public,anon,service_role;
grant execute on function public.award_loyalty_stamp_with_code(uuid,text,uuid,text,integer,text) to authenticated;

alter function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text) rename to redeem_loyalty_reward_with_code_limited_internal;
revoke all on function public.redeem_loyalty_reward_with_code_limited_internal(uuid,text,uuid,uuid,text) from public,anon,authenticated,service_role;
create function public.redeem_loyalty_reward_with_code(p_venue_member_id uuid,p_code_hash text,p_reward_id uuid,p_idempotency_key uuid,p_redemption_reference text) returns jsonb
language plpgsql security definer set search_path='' as $limit$
declare n integer; v_now timestamptz:=clock_timestamp(); result jsonb;
begin
 perform 1 from public.venue_members vm join public.venues v on v.id=vm.venue_id
 where vm.id=p_venue_member_id and vm.user_id=auth.uid() and vm.role='owner' and v.is_active;
 if not found then raise exception 'loyalty-owner-required'; end if;
 insert into public.loyalty_code_attempts(member_id,window_start,attempts) values(p_venue_member_id,v_now,1)
 on conflict(member_id) do update set
 attempts=case when loyalty_code_attempts.window_start<=v_now-interval '1 minute' then 1 else loyalty_code_attempts.attempts+1 end,
 window_start=case when loyalty_code_attempts.window_start<=v_now-interval '1 minute' then v_now else loyalty_code_attempts.window_start end
 returning attempts into n;
 if n>30 then return jsonb_build_object('ok',false,'reason','loyalty-code-attempt-limit'); end if;
 -- Catch application refusals inside a subtransaction so the attempt persists.
 begin
  result:=public.redeem_loyalty_reward_with_code_limited_internal(p_venue_member_id,p_code_hash,p_reward_id,p_idempotency_key,p_redemption_reference); return result;
 exception when sqlstate 'P0001' then
  return jsonb_build_object('ok',false,'reason',SQLERRM);
 end;
end;
$limit$;
revoke all on function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text) from public,anon,service_role;
grant execute on function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text) to authenticated;

-- Extend the existing authenticated guest projection; no separate identity.
alter function public.read_guest_loyalty_card(uuid,uuid) rename to read_guest_loyalty_card_base_internal;
revoke all on function public.read_guest_loyalty_card_base_internal(uuid,uuid) from public,anon,authenticated,service_role;
create function public.read_guest_loyalty_card(p_guest_id uuid,p_player_session_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $card$
declare result jsonb; account uuid;
begin
 result:=public.read_guest_loyalty_card_base_internal(p_guest_id,p_player_session_id);
 select a.id into account from public.loyalty_accounts a join public.player_account_guests g on g.player_account_id=a.player_account_id
 join public.venues v on v.id=a.venue_id where g.guest_id=p_guest_id and v.slug=result->>'venueSlug';
 return result||public.loyalty_reward_summary(account);
end;
$card$;
revoke all on function public.read_guest_loyalty_card(uuid,uuid) from public,anon,authenticated;
grant execute on function public.read_guest_loyalty_card(uuid,uuid) to service_role;
