-- Local-only game preference. Does not change package entitlements, existing
-- game settings, scores, XP, prize configs or any historical rights.
alter table public.venue_module_settings
  add column headfootball_enabled boolean not null default true;

comment on column public.venue_module_settings.headfootball_enabled is
  'Owner preference for local two-player football. Games package still required; no XP/time/league/prize accrual.';

-- Existing owners_toggle_included_loyalty policy already restricts UPDATE to
-- authenticated owners of an active venue with the games package. Grant only
-- the new preference column; never grant table-wide UPDATE or package writes.
grant update (headfootball_enabled) on public.venue_module_settings to authenticated;
