-- Private customer balance read. No account creation, earning, redemption,
-- guest transfer, verification or owner permission changes.
create function public.read_guest_loyalty_card(
    p_guest_id uuid, p_player_session_id uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_player uuid;
    v_venue public.venues;
    v_venue_id uuid;
    v_modules public.venue_module_settings;
    v_settings public.venue_loyalty_settings;
    v_balance bigint;
    v_has_account boolean;
begin
    -- Resolve both identities in DB. Neither a recipient account nor a venue
    -- supplied by the browser can redirect this query.
    perform pg_advisory_xact_lock(hashtextextended(p_guest_id::text,0));
    perform 1 from public.guest_sessions where id=p_guest_id for update;
    if not found then raise exception 'loyalty-auth-required'; end if;
    select player_account_id into v_player from public.player_account_guests where guest_id=p_guest_id;
    select vt.venue_id into v_venue_id from public.guest_table_sessions gts
      join public.venue_tables vt on vt.id=gts.venue_table_id
     where gts.guest_id=p_guest_id and gts.status='active'
     order by gts.last_seen_at desc,gts.id limit 1;
    if v_player is null or v_venue_id is null then raise exception 'loyalty-code-session-required'; end if;
    -- Reuses existing ownership, active/fresh table and verified-player-session
    -- checks. Anonymous guest-first accounts remain supported. No GPS bypass.
    perform public.lock_loyalty_code_customer(p_guest_id,v_player,v_venue_id,p_player_session_id);
    select * into v_venue from public.venues where id=v_venue_id for share;
    if not found or not v_venue.is_active then raise exception 'loyalty-venue-inactive'; end if;
    select * into v_modules from public.venue_module_settings where venue_id=v_venue_id for share;
    if not found then raise exception 'module-settings-unavailable'; end if;
    if not (v_modules.package='loyalty' or (v_modules.package='games' and v_modules.loyalty_enabled)) then
        raise exception 'loyalty-module-disabled';
    end if;
    select * into v_settings from public.venue_loyalty_settings where venue_id=v_venue_id for share;
    if not found then raise exception 'loyalty-settings-unavailable'; end if;

    -- Only a successful query with no matching account means zero. Missing
    -- tables/columns, privilege and connection errors propagate as failures.
    select stamp_balance into v_balance from public.loyalty_accounts
     where venue_id=v_venue_id and player_account_id=v_player for share;
    v_has_account := found;
    if not v_has_account then v_balance := 0; end if;
    -- A lock wait may outlast the customer session. Recheck wall-clock expiry
    -- before returning private financial data, never return an old identity.
    perform public.lock_loyalty_code_customer(p_guest_id,v_player,v_venue_id,p_player_session_id);
    return jsonb_build_object('ok',true,'venueSlug',v_venue.slug,'venueName',v_venue.name,
        'stampCount',v_balance,'hasAccount',v_has_account,'stampGoal',v_settings.stamp_goal,
        'rewardDescription',v_settings.reward_description,'campaignModel',v_settings.campaign_model,
        'checkedAt',clock_timestamp());
end;
$$;
revoke all on function public.read_guest_loyalty_card(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.read_guest_loyalty_card(uuid,uuid) to service_role;
