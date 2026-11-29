-- V2-04C.1: accept only verified Google identities when a guest claims or
-- recovers a stable player account. The account and merge model stays provider
-- agnostic through player_accounts.auth_user_id.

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
        select 1
          from auth.users as au
         where au.id = p_auth_user_id
           and au.email is not null
           and au.email_confirmed_at is not null
           and exists (
               select 1
                 from auth.identities as ai
                where ai.user_id = au.id
                  and ai.provider = 'google'
           )
    ) then
        return jsonb_build_object('ok', false, 'reason', 'verified_google_required');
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

comment on function public.claim_player_account(uuid, uuid) is
    'Claims or recovers a stable player account for a verified Google auth identity.';

revoke all on function public.claim_player_account(uuid, uuid)
    from public, anon, authenticated;
grant execute on function public.claim_player_account(uuid, uuid)
    to service_role;
