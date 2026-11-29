-- Package rights are platform-owned. Merchant owners may only opt into the
-- loyalty module included in their games package. No XP/stamp data is changed.
create table public.venue_module_settings (
    venue_id uuid primary key references public.venues(id) on delete cascade,
    package text not null default 'games' check (package in ('games', 'loyalty')),
    loyalty_enabled boolean not null default false
);

comment on column public.venue_module_settings.package is
    'Platform-owned package: games includes optional free loyalty; loyalty has no games entitlement.';
comment on column public.venue_module_settings.loyalty_enabled is
    'Owner opt-in for the games package. The loyalty package always includes an active loyalty module.';

insert into public.venue_module_settings (venue_id)
select id from public.venues;

create function public.seed_venue_module_settings()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
    insert into public.venue_module_settings (venue_id) values (new.id);
    return new;
end;
$$;

create trigger venues_seed_module_settings
after insert on public.venues
for each row execute function public.seed_venue_module_settings();

revoke all on function public.seed_venue_module_settings()
from public, anon, authenticated, service_role;

alter table public.venue_module_settings enable row level security;
revoke all on public.venue_module_settings from public, anon, authenticated;
grant select on public.venue_module_settings to authenticated;
-- A table-wide UPDATE grant would let an owner upgrade the package through
-- the Data API. Only this preference column is writable by authenticated users.
grant update (loyalty_enabled) on public.venue_module_settings to authenticated;
grant select, insert, update, delete on public.venue_module_settings to service_role;

create policy owners_read_venue_module_settings
on public.venue_module_settings for select to authenticated
using (exists (
    select 1 from public.venue_members as vm
    join public.venues as v on v.id = vm.venue_id
    where vm.venue_id = venue_module_settings.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
));

create policy owners_toggle_included_loyalty
on public.venue_module_settings for update to authenticated
using (package = 'games' and exists (
    select 1 from public.venue_members as vm
    join public.venues as v on v.id = vm.venue_id
    where vm.venue_id = venue_module_settings.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
))
with check (package = 'games' and exists (
    select 1 from public.venue_members as vm
    join public.venues as v on v.id = vm.venue_id
    where vm.venue_id = venue_module_settings.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
));
