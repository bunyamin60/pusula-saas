import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getGuestModuleContext } from "@/lib/guestGameAccessServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { resolveVenueModules } from "@/lib/venueModules";
import { getVenueModuleSettings, VenueModuleError } from "@/lib/venueModulesServer";
import type { CustomerVenueModules } from "@/lib/customerVenueModules";

// Navigation metadata only. Private balances/settings are read separately with
// the customer's current signed guest and player session, never DEMO fallbacks.
export async function getCustomerVenueModules(
  guestId: string, requestedSlug: string, client: SupabaseClient = getSupabaseAdmin(),
): Promise<CustomerVenueModules> {
  const context = await getGuestModuleContext(guestId, client);
  if (context.venueSlug !== requestedSlug) throw new VenueModuleError("venue-mismatch", 403);
  const modules = resolveVenueModules(await getVenueModuleSettings(context.venueId, client));
  return { venueSlug: context.venueSlug, modules };
}
