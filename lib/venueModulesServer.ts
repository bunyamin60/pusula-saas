import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  resolveVenueModules,
  type VenueModule,
  type VenueModuleSettings,
} from "@/lib/venueModules";

export class VenueModuleError extends Error {
  constructor(public readonly reason: string, public readonly status: number) {
    super(reason);
  }
}

export function validateModuleSettings(data: unknown): VenueModuleSettings {
  const row = data as Partial<VenueModuleSettings> | null;
  if (
    !row || typeof row.venue_id !== "string" ||
    (row.package !== "games" && row.package !== "loyalty") ||
    typeof row.loyalty_enabled !== "boolean"
  ) {
    throw new VenueModuleError("module-settings-unavailable", 503);
  }
  return row as VenueModuleSettings;
}

// venueId must come from authenticated membership or a server-resolved guest
// table session. Never pass a venue identity supplied by the customer here.
export async function getVenueModuleSettings(venueId: string, client: SupabaseClient) {
  const { data, error } = await client
    .from("venue_module_settings")
    .select("venue_id, package, loyalty_enabled")
    .eq("venue_id", venueId)
    .maybeSingle();
  if (error) throw new VenueModuleError("module-settings-unavailable", 503);
  const settings = validateModuleSettings(data);
  if (settings.venue_id !== venueId) {
    throw new VenueModuleError("module-settings-unavailable", 503);
  }
  return settings;
}

// Shared server gate for the subsequent game/loyalty integrations. Missing
// schema, rows or invalid package values never grant module access.
export async function requireVenueModule(
  venueId: string,
  module: VenueModule,
  client: SupabaseClient,
) {
  const access = resolveVenueModules(await getVenueModuleSettings(venueId, client));
  if (!(module === "games" ? access.gamesEnabled : access.loyaltyEnabled)) {
    throw new VenueModuleError("module-disabled", 403);
  }
  return access;
}
