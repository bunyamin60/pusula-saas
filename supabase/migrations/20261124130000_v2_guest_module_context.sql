-- Read-only server context for package authorization. No client tenant or
-- package claim participates in venue resolution. Physical verification is
-- still enforced by the existing earning/Quiz RPCs, not replaced here.
create function public.get_guest_module_context(p_guest_id uuid)
returns table (venue_id uuid, venue_slug text, session_id uuid)
language sql stable security definer set search_path = ''
as $$
    select v.id, v.slug, gts.id
      from public.guest_table_sessions as gts
      join public.venue_tables as vt on vt.id = gts.venue_table_id
      join public.venues as v on v.id = vt.venue_id
     where gts.guest_id = p_guest_id
       and gts.status = 'active'
       and gts.last_seen_at >= now() - interval '2 minutes'
       and vt.is_active and v.is_active
     order by gts.last_seen_at desc, gts.id
     limit 1;
$$;

revoke all on function public.get_guest_module_context(uuid)
from public, anon, authenticated;
grant execute on function public.get_guest_module_context(uuid) to service_role;
