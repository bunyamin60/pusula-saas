import { getMerchantAuthState } from "@/lib/merchantAuth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { requireVenueModule, VenueModuleError } from "@/lib/venueModulesServer";
import { gameModuleErrorResponse } from "@/lib/guestGameAccessServer";
import { sanitizeTenantId } from "@/lib/tenant";

const json = (b: unknown, status = 200) => Response.json(b, { status, headers: { "Cache-Control": "private, no-store" } });
async function context(request: Request) {
  const slug = sanitizeTenantId(new URL(request.url).searchParams.get("venue"))?.toLowerCase();
  if (!slug) throw new VenueModuleError("invalid-venue", 400);
  const client = await createServerSupabaseClient();
  const auth = await getMerchantAuthState(slug, client);
  if (auth.status !== "authorized") throw new VenueModuleError(auth.status, auth.status === "unauthenticated" ? 401 : 403);
  await requireVenueModule(auth.access.venue.id, "games", client);
  return { client, venueId: auth.access.venue.id };
}
function failure(e: unknown) { return gameModuleErrorResponse(e) ?? json({ ok: false, reason: "game-settings-unavailable" }, 503); }
export async function GET(request: Request) {
  try {
    const { client, venueId } = await context(request);
    const { data, error } = await client.from("venue_module_settings").select("headfootball_enabled").eq("venue_id", venueId).maybeSingle();
    if (error || typeof data?.headfootball_enabled !== "boolean") throw new VenueModuleError("game-settings-unavailable", 503);
    return json({ ok: true, enabled: data.headfootball_enabled });
  } catch (e) { return failure(e); }
}
export async function PATCH(request: Request) {
  try {
    if (request.headers.get("origin") !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site") return json({ ok: false, reason: "invalid-origin" }, 403);
    const { client, venueId } = await context(request);
    const raw = await request.text(); if (raw.length > 100) return json({ ok: false, reason: "invalid-preference" }, 400);
    let b; try { b = JSON.parse(raw); } catch { return json({ ok: false, reason: "invalid-preference" }, 400); }
    if (!b || typeof b.enabled !== "boolean" || Object.keys(b).join() !== "enabled") return json({ ok: false, reason: "invalid-preference" }, 400);
    const { data, error } = await client.from("venue_module_settings").update({ headfootball_enabled: b.enabled }).eq("venue_id", venueId).eq("package", "games").select("headfootball_enabled").maybeSingle();
    if (error) throw new VenueModuleError("game-settings-unavailable", 503);
    if (!data) throw new VenueModuleError("game-settings-changed", 409);
    return json({ ok: true, enabled: data.headfootball_enabled });
  } catch (e) { return failure(e); }
}
