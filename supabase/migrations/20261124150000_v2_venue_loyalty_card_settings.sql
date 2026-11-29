-- Presentation settings only; no stamp balance, earning or redemption logic.
-- Intentionally unseeded: an absent row is an explicitly labelled DEMO.
create table public.venue_loyalty_settings (
    venue_id uuid primary key references public.venues(id) on delete cascade,
    stamp_goal integer not null check (stamp_goal between 1 and 30),
    reward_description text not null check (
        length(btrim(reward_description)) between 1 and 500
    )
);

alter table public.venue_loyalty_settings enable row level security;
revoke all on public.venue_loyalty_settings from public, anon, authenticated;
grant select on public.venue_loyalty_settings to authenticated;
grant update (stamp_goal, reward_description) on public.venue_loyalty_settings to authenticated;
grant select, insert, update, delete on public.venue_loyalty_settings to service_role;

create policy owners_read_loyalty_card_settings
on public.venue_loyalty_settings for select to authenticated
using (exists (
    select 1 from public.venue_members vm join public.venues v on v.id = vm.venue_id
    where vm.venue_id = venue_loyalty_settings.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
));

create policy owners_update_loyalty_card_settings
on public.venue_loyalty_settings for update to authenticated
using (exists (
    select 1 from public.venue_members vm join public.venues v on v.id = vm.venue_id
    where vm.venue_id = venue_loyalty_settings.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
))
with check (exists (
    select 1 from public.venue_members vm join public.venues v on v.id = vm.venue_id
    where vm.venue_id = venue_loyalty_settings.venue_id
      and vm.user_id = auth.uid() and vm.role = 'owner' and v.is_active
));
