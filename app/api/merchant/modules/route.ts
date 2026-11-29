import { getMerchantAuthState } from "@/lib/merchantAuth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { sanitizeTenantId } from "@/lib/tenant";
import { parseLoyaltyPreference, resolveVenueModules } from "@/lib/venueModules";
import {
  getVenueModuleSettings,
  validateModuleSettings,
  VenueModuleError,
} from "@/lib/venueModulesServer";

const HEADERS = { "Cache-Control": "private, no-store" };

async function context(request: Request) {
  const slug = sanitizeTenantId(new URL(request.url).searchParams.get("venue"))?.toLowerCase();
  if (!slug) throw new VenueModuleError("invalid-venue", 400);
  const client = await createServerSupabaseClient();
  const auth = await getMerchantAuthState(slug, client);
  if (auth.status !== "authorized") {
    throw new VenueModuleError(auth.status, auth.status === "unauthenticated" ? 401 : 403);
  }
  return { client, venueId: auth.access.venue.id };
}

function failure(error: unknown) {
  return Response.json(
    { ok: false, reason: error instanceof VenueModuleError ? error.reason : "module-settings-failed" },
    { status: error instanceof VenueModuleError ? error.status : 500, headers: HEADERS },
  );
}

export async function GET(request: Request) {
  try {
    const { client, venueId } = await context(request);
    const settings = await getVenueModuleSettings(venueId, client);
    return Response.json({ ok: true, modules: resolveVenueModules(settings) }, { headers: HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) {
      throw new VenueModuleError("invalid-origin", 403);
    }
    const { client, venueId } = await context(request);
    let body: unknown;
    try { body = await request.json(); } catch {
      throw new VenueModuleError("invalid-preference", 400);
    }
    const loyaltyEnabled = parseLoyaltyPreference(body);
    if (loyaltyEnabled === null) throw new VenueModuleError("invalid-preference", 400);
    const settings = await getVenueModuleSettings(venueId, client);
    if (settings.package !== "games") {
      throw new VenueModuleError("loyalty-included-in-package", 409);
    }
    const { data, error } = await client
      .from("venue_module_settings")
      .update({ loyalty_enabled: loyaltyEnabled })
      .eq("venue_id", venueId)
      .eq("package", "games")
      .select("venue_id, package, loyalty_enabled")
      .maybeSingle();
    if (error) throw new VenueModuleError("module-settings-unavailable", 503);
    if (!data) throw new VenueModuleError("module-settings-changed", 409);
    const saved = validateModuleSettings(data);
    if (saved.venue_id !== venueId) throw new VenueModuleError("module-settings-unavailable", 503);
    return Response.json({ ok: true, modules: resolveVenueModules(saved) }, { headers: HEADERS });
  } catch (error) {
    return failure(error);
  }
}
