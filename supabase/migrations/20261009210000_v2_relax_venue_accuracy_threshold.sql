-- Relax only the GPS accuracy tolerance for the Arada Cadde 54 DEV venue.
-- The physical verification radius and verification TTL remain unchanged.

do $$
declare
    v_radius_before integer;
    v_accuracy_before integer;
    v_ttl_before integer;
    v_radius_after integer;
    v_accuracy_after integer;
    v_ttl_after integer;
begin
    select verification_radius_m,
           verification_max_accuracy_m,
           verification_ttl_minutes
      into v_radius_before, v_accuracy_before, v_ttl_before
      from public.venues
     where slug = 'arada_cadde54'
     for update;

    if not found then
        raise exception 'Expected venue arada_cadde54 was not found';
    end if;

    if v_radius_before is distinct from 150
       or v_accuracy_before is distinct from 100
       or v_ttl_before is distinct from 30 then
        raise exception
            'Unexpected venue verification settings for arada_cadde54 (radius %, accuracy %, ttl %)',
            v_radius_before,
            v_accuracy_before,
            v_ttl_before;
    end if;

    update public.venues
       set verification_max_accuracy_m = 200
     where slug = 'arada_cadde54';

    select verification_radius_m,
           verification_max_accuracy_m,
           verification_ttl_minutes
      into v_radius_after, v_accuracy_after, v_ttl_after
      from public.venues
     where slug = 'arada_cadde54';

    if v_radius_after is distinct from v_radius_before
       or v_accuracy_after is distinct from 200
       or v_ttl_after is distinct from v_ttl_before then
        raise exception
            'Venue verification settings were not updated as expected (radius %, accuracy %, ttl %)',
            v_radius_after,
            v_accuracy_after,
            v_ttl_after;
    end if;
end;
$$;
