-- Shopping stamps become immutable reward rights, not game/XP coupons.
-- Pending stamps retain their absolute count across campaign edits. An edit
-- applies the NEW terms immediately to pending stamps in the same transaction.
-- Issued rights keep their original terms forever; redemption never debits
-- stamps again. Reconciliation: balance = SUM(stamp_event.delta) - SUM(reward.goal).
alter table public.loyalty_stamp_events add constraint loyalty_stamp_events_reward_source_key
    unique(id,loyalty_account_id,venue_id,player_account_id);
create table public.loyalty_rewards (
    id uuid primary key default gen_random_uuid(),
    loyalty_account_id uuid not null,
    venue_id uuid not null,
    player_account_id uuid not null,
    stamp_goal integer not null check(stamp_goal between 1 and 30),
    reward_description text not null check(length(btrim(reward_description)) between 1 and 500),
    campaign_model text not null check(campaign_model in ('PER_ITEM','PER_PURCHASE')),
    source_kind text not null check(source_kind in ('purchase','campaign_change','migration_backfill')),
    source_reference uuid not null,
    source_ordinal bigint not null check(source_ordinal>0),
    source_stamp_event_id uuid,
    actor_user_id uuid,
    actor_member_id uuid,
    actor_role text,
    earned_at timestamptz not null default clock_timestamp(),
    foreign key(loyalty_account_id,venue_id,player_account_id)
        references public.loyalty_accounts(id,venue_id,player_account_id) on delete restrict,
    foreign key(source_stamp_event_id,loyalty_account_id,venue_id,player_account_id)
        references public.loyalty_stamp_events(id,loyalty_account_id,venue_id,player_account_id) on delete restrict,
    check((actor_user_id is null and actor_member_id is null and actor_role is null)
       or (actor_user_id is not null and actor_member_id is not null and actor_role is not null and actor_role='owner')),
    check(source_kind<>'purchase' or (source_stamp_event_id is not null and actor_user_id is not null)),
    unique(loyalty_account_id,source_reference,source_ordinal),
    unique(id,loyalty_account_id,venue_id,player_account_id)
);
create index loyalty_rewards_account_time_idx on public.loyalty_rewards(loyalty_account_id,earned_at,id);
alter table public.loyalty_rewards enable row level security;
revoke all on public.loyalty_rewards from public,anon,authenticated,service_role;
grant select on public.loyalty_rewards to authenticated,service_role;
create policy owners_read_loyalty_rewards on public.loyalty_rewards for select to authenticated using(exists(
    select 1 from public.venue_members vm join public.venues v on v.id=vm.venue_id
     where vm.venue_id=loyalty_rewards.venue_id and vm.user_id=auth.uid() and vm.role='owner' and v.is_active
));
create trigger loyalty_rewards_immutable before update or delete or truncate on public.loyalty_rewards
for each statement execute function public.reject_loyalty_audit_mutation();

alter table public.loyalty_reward_redemptions add column reward_id uuid unique;
alter table public.loyalty_reward_redemptions add constraint loyalty_redemptions_reward_scope_fk
    foreign key(reward_id,loyalty_account_id,venue_id,player_account_id)
    references public.loyalty_rewards(id,loyalty_account_id,venue_id,player_account_id) on delete restrict;
-- Historical placeholder rows may have NULL reward_id. New redemption RPCs
-- always link a concrete right, whose unique key prevents concurrent reuse.
alter table public.loyalty_customer_codes add column consumed_redemption_id uuid
    references public.loyalty_reward_redemptions(id) on delete restrict;
alter table public.loyalty_customer_codes drop constraint loyalty_customer_codes_check1;
alter table public.loyalty_customer_codes add constraint loyalty_customer_codes_consumption_check check(
    (consumed_at is null and consumed_event_id is null and consumed_redemption_id is null and consumed_idempotency_key is null)
    or (consumed_at is not null and consumed_idempotency_key is not null
        and ((consumed_event_id is not null and consumed_redemption_id is null)
          or (consumed_event_id is null and consumed_redemption_id is not null)))
);

create function public.allocate_loyalty_rewards(
    p_account uuid,p_goal integer,p_description text,p_model text,p_kind text,p_source uuid,
    p_event uuid,p_actor uuid,p_member uuid
) returns bigint language plpgsql security definer set search_path='' as $$
declare v_account public.loyalty_accounts; v_count bigint;
begin
    select * into v_account from public.loyalty_accounts where id=p_account for update;
    if not found then raise exception 'loyalty-account-not-found'; end if;
    if p_goal is null or p_goal not between 1 and 30 then raise exception 'loyalty-invalid-campaign'; end if;
    v_count:=v_account.stamp_balance/p_goal;
    if v_count=0 then return 0; end if;
    insert into public.loyalty_rewards(loyalty_account_id,venue_id,player_account_id,stamp_goal,reward_description,
        campaign_model,source_kind,source_reference,source_ordinal,source_stamp_event_id,actor_user_id,actor_member_id,actor_role)
    select v_account.id,v_account.venue_id,v_account.player_account_id,p_goal,p_description,p_model,p_kind,p_source,
        n,p_event,p_actor,p_member,case when p_actor is null then null else 'owner' end
      from generate_series(1::bigint,v_count) n;
    update public.loyalty_accounts set stamp_balance=stamp_balance-v_count*p_goal,updated_at=clock_timestamp()
     where id=v_account.id;
    return v_count;
end;
$$;
revoke all on function public.allocate_loyalty_rewards(uuid,integer,text,text,text,uuid,uuid,uuid,uuid)
from public,anon,authenticated,service_role;

create function public.allocate_purchase_loyalty_rewards() returns trigger
language plpgsql security definer set search_path='' as $$
begin
    if new.event_type='purchase_stamp' then
        perform public.allocate_loyalty_rewards(new.loyalty_account_id,new.stamp_goal,new.reward_description,
            new.campaign_model,'purchase',new.id,new.id,new.actor_user_id,new.actor_member_id);
    end if;
    return new;
end;
$$;
revoke all on function public.allocate_purchase_loyalty_rewards() from public,anon,authenticated,service_role;
create trigger loyalty_purchase_reward_allocation after insert on public.loyalty_stamp_events
for each row execute function public.allocate_purchase_loyalty_rewards();

-- Only the owner RPC below may write campaign settings from an application.
-- It takes the venue/module locks BEFORE the settings row, like stamp writes.
-- This avoids reversing that order when an update converts many accounts.
revoke insert,update,delete on public.venue_loyalty_settings from authenticated,service_role;
revoke update(stamp_goal,reward_description,campaign_model) on public.venue_loyalty_settings from authenticated;
create function public.allocate_campaign_loyalty_rewards() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_account uuid; v_member uuid; v_actor uuid;
begin
    if tg_op='UPDATE' and old.stamp_goal=new.stamp_goal and old.reward_description=new.reward_description
        and old.campaign_model=new.campaign_model then return new; end if;
    select id,user_id into v_member,v_actor from public.venue_members
     where venue_id=new.venue_id and user_id=auth.uid() and role='owner';
    for v_account in select id from public.loyalty_accounts where venue_id=new.venue_id
        and stamp_balance>=new.stamp_goal order by id for update
    loop
        perform public.allocate_loyalty_rewards(v_account,new.stamp_goal,new.reward_description,new.campaign_model,
            'campaign_change',gen_random_uuid(),null,v_actor,v_member);
    end loop;
    return new;
end;
$$;
revoke all on function public.allocate_campaign_loyalty_rewards() from public,anon,authenticated,service_role;
create trigger loyalty_campaign_reward_allocation after insert or update on public.venue_loyalty_settings
for each row execute function public.allocate_campaign_loyalty_rewards();

create function public.set_owner_loyalty_campaign(p_venue_member_id uuid,p_stamp_goal integer,p_reward_description text,p_campaign_model text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_member public.venue_members; v_package public.venue_module_settings;
begin
    select * into v_member from public.venue_members where id=p_venue_member_id and user_id=auth.uid() for share;
    if not found or v_member.role<>'owner' then raise exception 'loyalty-owner-required'; end if;
    if p_stamp_goal is null or p_stamp_goal not between 1 and 30 or p_reward_description is null
       or length(btrim(p_reward_description)) not between 1 and 500 or p_campaign_model is null
       or p_campaign_model not in ('PER_ITEM','PER_PURCHASE') then raise exception 'loyalty-invalid-campaign'; end if;
    perform 1 from public.venues where id=v_member.venue_id and is_active for share;
    if not found then raise exception 'loyalty-venue-inactive'; end if;
    select * into v_package from public.venue_module_settings where venue_id=v_member.venue_id for update;
    if not found then raise exception 'module-settings-unavailable'; end if;
    if not(v_package.package='loyalty' or (v_package.package='games' and v_package.loyalty_enabled)) then raise exception 'loyalty-module-disabled'; end if;
    insert into public.venue_loyalty_settings(venue_id,stamp_goal,reward_description,campaign_model)
    values(v_member.venue_id,p_stamp_goal,btrim(p_reward_description),p_campaign_model)
    on conflict(venue_id) do update set stamp_goal=excluded.stamp_goal,reward_description=excluded.reward_description,campaign_model=excluded.campaign_model;
    return jsonb_build_object('ok',true,'stampGoal',p_stamp_goal,'rewardDescription',btrim(p_reward_description),'campaignModel',p_campaign_model);
end;
$$;
revoke all on function public.set_owner_loyalty_campaign(uuid,integer,text,text) from public,anon,service_role;
grant execute on function public.set_owner_loyalty_campaign(uuid,integer,text,text) to authenticated;

-- Keep the existing earning validations/body private, enriching its receipt
-- after the INSERT trigger has allocated all rights and retained the remainder.
alter function public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text,integer) rename to award_loyalty_purchase_stamp_base_internal;
revoke all on function public.award_loyalty_purchase_stamp_base_internal(uuid,uuid,uuid,text,integer) from public,anon,authenticated,service_role;
create function public.award_loyalty_purchase_stamp(p_venue_member_id uuid,p_player_account_id uuid,p_idempotency_key uuid,
    p_purchase_reference text,p_eligible_item_count integer default 1)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_result jsonb; v_count bigint; v_ids jsonb; v_balance bigint;
begin
    v_result:=public.award_loyalty_purchase_stamp_base_internal(p_venue_member_id,p_player_account_id,p_idempotency_key,p_purchase_reference,p_eligible_item_count);
    select count(*),coalesce(jsonb_agg(id order by source_ordinal),'[]'::jsonb) into v_count,v_ids from public.loyalty_rewards
     where source_stamp_event_id=(v_result->>'event_id')::uuid;
    select stamp_balance into v_balance from public.loyalty_accounts where id=(v_result->>'loyalty_account_id')::uuid;
    return v_result||jsonb_build_object('balance_after',v_balance,'rewards_earned',v_count,'earned_reward_ids',v_ids,'reward_ready',v_count>0);
end;
$$;
revoke all on function public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text,integer) from public,anon,authenticated,service_role;

create function public.loyalty_reward_summary(p_account uuid) returns jsonb
language sql stable security definer set search_path='' as $$
    select jsonb_build_object('availableRewardsCount',(select count(*) from public.loyalty_rewards r
            where r.loyalty_account_id=p_account and not exists(select 1 from public.loyalty_reward_redemptions d where d.reward_id=r.id)),
        'availableRewards',coalesce((select jsonb_agg(row_to_json(x)) from (
            select r.id as "rewardId",r.stamp_goal as "stampGoal",r.reward_description as "rewardDescription",
                r.campaign_model as "campaignModel",r.earned_at as "earnedAt"
            from public.loyalty_rewards r where r.loyalty_account_id=p_account
              and not exists(select 1 from public.loyalty_reward_redemptions d where d.reward_id=r.id)
            order by r.earned_at,r.id limit 50
        )x),'[]'::jsonb));
$$;
revoke all on function public.loyalty_reward_summary(uuid) from public,anon,authenticated,service_role;

alter function public.preview_loyalty_customer_code(uuid,text) rename to preview_loyalty_customer_code_base_internal;
revoke all on function public.preview_loyalty_customer_code_base_internal(uuid,text) from public,anon,authenticated,service_role;
create function public.preview_loyalty_customer_code(p_venue_member_id uuid,p_code_hash text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_result jsonb; v_account uuid;
begin
    v_result:=public.preview_loyalty_customer_code_base_internal(p_venue_member_id,p_code_hash);
    select a.id into v_account from public.loyalty_accounts a join public.loyalty_customer_codes c
      on c.venue_id=a.venue_id and c.player_account_id=a.player_account_id where c.code_hash=p_code_hash;
    return v_result||public.loyalty_reward_summary(v_account);
end;
$$;
revoke all on function public.preview_loyalty_customer_code(uuid,text) from public,anon,service_role;
grant execute on function public.preview_loyalty_customer_code(uuid,text) to authenticated;

create function public.read_guest_loyalty_rewards(p_guest_id uuid,p_player_session_id uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_card jsonb; v_account uuid;
begin
    v_card:=public.read_guest_loyalty_card(p_guest_id,p_player_session_id);
    select a.id into v_account from public.loyalty_accounts a join public.player_account_guests g
      on g.player_account_id=a.player_account_id join public.venues v on v.id=a.venue_id
     where g.guest_id=p_guest_id and v.slug=v_card->>'venueSlug';
    return jsonb_build_object('ok',true,'venueSlug',v_card->>'venueSlug')||public.loyalty_reward_summary(v_account);
end;
$$;
revoke all on function public.read_guest_loyalty_rewards(uuid,uuid) from public,anon,authenticated;
grant execute on function public.read_guest_loyalty_rewards(uuid,uuid) to service_role;

create function public.redeem_loyalty_reward_with_code(p_venue_member_id uuid,p_code_hash text,p_reward_id uuid,
    p_idempotency_key uuid,p_redemption_reference text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_member public.venue_members; v_code public.loyalty_customer_codes; v_modules public.venue_module_settings;
    v_reward public.loyalty_rewards; v_redemption public.loyalty_reward_redemptions;
    v_reference text:=btrim(p_redemption_reference); v_duplicate boolean:=false; v_player_auth uuid;
begin
    select * into v_member from public.venue_members where id=p_venue_member_id and user_id=auth.uid();
    if not found or v_member.role<>'owner' then raise exception 'loyalty-owner-required'; end if;
    if p_reward_id is null or p_idempotency_key is null or v_reference is null
       or length(v_reference) not between 1 and 120 then raise exception 'loyalty-invalid-redemption'; end if;
    select * into v_code from public.loyalty_customer_codes where venue_id=v_member.venue_id and code_hash=p_code_hash;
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
$$;
revoke all on function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text) from public,anon,service_role;
grant execute on function public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text) to authenticated;

-- Existing unconverted balances are adopted once under current venue settings.
-- System backfill is labelled honestly; no fabricated staff identity/event.
do $$
declare a record;
begin
    for a in select la.id,s.stamp_goal,s.reward_description,s.campaign_model from public.loyalty_accounts la
        join public.venue_loyalty_settings s on s.venue_id=la.venue_id where la.stamp_balance>=s.stamp_goal order by la.id
    loop
        perform public.allocate_loyalty_rewards(a.id,a.stamp_goal,a.reward_description,a.campaign_model,
            'migration_backfill',gen_random_uuid(),null,null,null);
    end loop;
end;
$$;
