import "server-only";
import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { requireVenueModule, VenueModuleError } from "@/lib/venueModulesServer";

// Callers pass only the guest ID resolved by the signed device-cookie helper.
// The read-only RPC resolves a fresh table/venue with active venue and table.
export async function getGuestModuleContext(
  guestId: string,
  client: SupabaseClient = getSupabaseAdmin(),
) {
  const { data, error } = await client.rpc("get_guest_module_context", {
    p_guest_id: guestId,
  });
  if (error) throw new VenueModuleError("module-context-unavailable", 503);
  if (Array.isArray(data) && data.length === 0) {
    throw new VenueModuleError("active_session_required", 403);
  }
  if (!Array.isArray(data) || data.length !== 1) {
    throw new VenueModuleError("module-context-unavailable", 503);
  }
  const row = data[0] as { venue_id?: unknown; venue_slug?: unknown; session_id?: unknown } | null;
  if (!row || typeof row.venue_id !== "string" || !row.venue_id ||
      typeof row.venue_slug !== "string" || !row.venue_slug ||
      typeof row.session_id !== "string" || !row.session_id) {
    throw new VenueModuleError("module-context-unavailable", 503);
  }
  return { venueId: row.venue_id, venueSlug: row.venue_slug, sessionId: row.session_id };
}

export async function requireGuestGames(
  guestId: string,
  client: SupabaseClient = getSupabaseAdmin(),
) {
  const context = await getGuestModuleContext(guestId, client);
  await requireVenueModule(context.venueId, "games", client);
  return context;
}

export function throwGameAccrualError(error: unknown): never {
  const candidate = error as { code?: string; message?: string } | null;
  const statuses: Record<string, number> = {
    "server_authoritative_submission_required": 400,
    "active_session_required": 403,
    "venue_verification_required": 403,
    "module-disabled": 403,
    "guest-session-changed": 409,
    "module-settings-unavailable": 503,
  };
  if (candidate?.code === "P0001" && candidate.message && statuses[candidate.message]) {
    throw new VenueModuleError(candidate.message, statuses[candidate.message]);
  }
  if (candidate?.code === "PGRST202" || candidate?.code === "42883") {
    throw new VenueModuleError("atomic-accrual-unavailable", 503);
  }
  throw error;
}

export function gameModuleErrorResponse(error: unknown, extra: Record<string, unknown> = {}) {
  if (!(error instanceof VenueModuleError)) return null;
  return NextResponse.json(
    { ...extra, ok: false, reason: error.reason },
    { status: error.status, headers: { "Cache-Control": "private, no-store" } },
  );
}
