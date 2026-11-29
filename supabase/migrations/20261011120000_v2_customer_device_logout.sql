-- V2-04C.1: log a customer out on one device without changing stable account
-- ownership. Rotate the guest identity and preserve only a fresh physical table
-- context; venue verification, profile, XP and game history are never copied.

create or replace function public.logout_player_device(
    p_guest_id uuid,
    p_player_session_id uuid,
    p_new_guest_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_player_account_id uuid;
    v_table_session_id uuid;
    v_table_id uuid;
    v_last_seen_at timestamptz;
    v_new_table_session_id uuid;
begin
    if p_guest_id is null
       or p_player_session_id is null
       or p_new_guest_id is null
       or p_guest_id = p_new_guest_id then
        return jsonb_build_object('ok', false, 'reason', 'invalid_request');
    end if;

    perform pg_advisory_xact_lock(hashtextextended(p_guest_id::text, 0));
    perform pg_advisory_xact_lock(hashtextextended(p_new_guest_id::text, 0));

    select pas.player_account_id
      into v_player_account_id
      from public.player_auth_sessions as pas
      join public.player_account_guests as pag
        on pag.player_account_id = pas.player_account_id
       and pag.guest_id = p_guest_id
     where pas.id = p_player_session_id
       and pas.revoked_at is null
       and pas.expires_at > v_now
     for update of pas;

    if v_player_account_id is null then
        return jsonb_build_object('ok', false, 'reason', 'invalid_player_session');
    end if;

    if exists (select 1 from public.guest_sessions where id = p_new_guest_id) then
        return jsonb_build_object('ok', false, 'reason', 'guest_id_conflict');
    end if;

    select gts.id, gts.venue_table_id, gts.last_seen_at
      into v_table_session_id, v_table_id, v_last_seen_at
      from public.guest_table_sessions as gts
      join public.venue_tables as vt
        on vt.id = gts.venue_table_id
       and vt.is_active = true
      join public.venues as v
        on v.id = vt.venue_id
       and v.is_active = true
     where gts.guest_id = p_guest_id
       and gts.status = 'active'
     order by gts.last_seen_at desc
     limit 1
     for update of gts;

    insert into public.guest_sessions (id, last_seen_at)
    values (p_new_guest_id, v_now);

    if v_table_session_id is not null then
        update public.guest_table_sessions
           set status = 'ended',
               ended_at = case
                   when v_last_seen_at < v_now - interval '2 minutes'
                       then v_last_seen_at
                   else v_now
               end,
               last_seen_at = case
                   when v_last_seen_at < v_now - interval '2 minutes'
                       then v_last_seen_at
                   else v_now
               end,
               game_type = null,
               game_started_at = null
         where id = v_table_session_id;

        if v_last_seen_at >= v_now - interval '2 minutes' then
            insert into public.guest_table_sessions (
                guest_id,
                venue_table_id,
                started_at,
                last_seen_at
            )
            values (
                p_new_guest_id,
                v_table_id,
                v_now,
                v_now
            )
            returning id into v_new_table_session_id;
        end if;
    end if;

    update public.player_auth_sessions
       set revoked_at = v_now,
           last_seen_at = v_now
     where id = p_player_session_id;

    return jsonb_build_object(
        'ok', true,
        'new_guest_id', p_new_guest_id,
        'table_session_transferred', v_new_table_session_id is not null
    );
end;
$$;

comment on function public.logout_player_device(uuid, uuid, uuid) is
    'Revokes one customer session and rotates that browser to a new anonymous guest without copying venue verification or stable account data.';

revoke all on function public.logout_player_device(uuid, uuid, uuid)
    from public, anon, authenticated;
grant execute on function public.logout_player_device(uuid, uuid, uuid)
    to service_role;
