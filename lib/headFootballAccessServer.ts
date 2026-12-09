import "server-only";
import { requireGuestGames } from "@/lib/guestGameAccessServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { VenueModuleError } from "@/lib/venueModulesServer";

export async function requireHeadFootball(guestId: string, requestedSlug: string) {
  const client = getSupabaseAdmin();
  const context = await requireGuestGames(guestId, client);
  if (requestedSlug !== context.venueSlug) throw new VenueModuleError("venue-mismatch", 403);
  const { data, error } = await client.from("venue_module_settings").select("headfootball_enabled").eq("venue_id", context.venueId).maybeSingle();
  if (error) throw new VenueModuleError("game-settings-unavailable", 503);
  if (!data || typeof data.headfootball_enabled !== "boolean") throw new VenueModuleError("game-settings-unavailable", 503);
  if (!data.headfootball_enabled) throw new VenueModuleError("game-disabled", 403);
  return { venueSlug: context.venueSlug, rewardsEnabled: false as const };
}
