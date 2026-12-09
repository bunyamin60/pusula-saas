import "server-only";
import { getMerchantAuthState } from "@/lib/merchantAuth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { sanitizeTenantId } from "@/lib/tenant";
const HEADERS = { "Cache-Control": "private, no-store" };
export const loyaltyJSON = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });
export class LoyaltyError extends Error {
  constructor(public reason: string, public status: number) { super(reason); }
}
export function requireLoyaltyWrite(request: Request) {
  if (request.headers.get("origin") !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site") throw new LoyaltyError("invalid-origin", 403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new LoyaltyError("json-required", 415);
}
export async function merchantLoyaltyContext(request: Request) {
  const slug = sanitizeTenantId(new URL(request.url).searchParams.get("venue"))?.toLowerCase();
  if (!slug) throw new LoyaltyError("invalid-venue", 400);
  const client = await createServerSupabaseClient();
  const auth = await getMerchantAuthState(slug, client);
  if (auth.status !== "authorized") throw new LoyaltyError(auth.status, auth.status === "unauthenticated" ? 401 : 403);
  const { data, error } = await client.from("venue_members").select("id")
    .eq("venue_id", auth.access.venue.id).eq("user_id", auth.access.userId).eq("role", "owner").maybeSingle();
  if (error) throw new LoyaltyError("loyalty-membership-unavailable", 503);
  if (!data || typeof data.id !== "string") throw new LoyaltyError("unauthorized", 403);
  return { client, memberId: data.id, venueSlug: auth.access.venue.slug };
}
export function assertLoyaltyResult(data: { ok?: boolean; reason?: string } | null) {
  if (data?.ok !== true) throw Object.assign(new Error(data?.reason ?? "loyalty-purchase-failed"), { code: "P0001" });
}
export function loyaltyFailure(error: unknown) {
  if (error instanceof LoyaltyError) return loyaltyJSON({ ok: false, reason: error.reason }, error.status);
  const e = error as { code?: string; message?: string } | null;
  const statuses: Record<string, number> = {
    "loyalty-code-attempt-limit": 429,
    "loyalty-auth-required": 401, "loyalty-owner-required": 403, "loyalty-self-award-forbidden": 403,
    "loyalty-venue-inactive": 403, "loyalty-module-disabled": 403, "loyalty-player-not-found": 404,
    "loyalty-invalid-request": 400, "loyalty-invalid-quantity": 400, "loyalty-idempotency-conflict": 409,
    "loyalty-purchase-conflict": 409, "module-settings-unavailable": 503, "loyalty-settings-unavailable": 503,
    "loyalty-code-invalid": 400, "loyalty-code-used": 409, "loyalty-code-session-required": 403,
    "loyalty-player-session-required": 403, "loyalty-code-throttled": 429, "loyalty-campaign-changed": 409,
    "loyalty-invalid-campaign": 400, "loyalty-invalid-redemption": 400, "loyalty-reward-not-found": 404,
    "loyalty-reward-already-used": 409, "loyalty-redemption-conflict": 409, "loyalty-self-redemption-forbidden": 403,
    "weekly-games-required": 403, "weekly-session-required": 403, "weekly-player-auth-required": 403,
    "weekly-prize-used": 409, "weekly-prize-expired": 409, "weekly-invalid-code": 400, "weekly-idempotency-conflict": 409,
  };
  if (e?.code === "P0001" && e.message && statuses[e.message]) return loyaltyJSON({ ok: false, reason: e.message }, statuses[e.message]);
  if (e?.code && ["PGRST202", "PGRST205", "42883", "42P01", "42703"].includes(e.code)) return loyaltyJSON({ ok: false, reason: "loyalty-schema-unavailable" }, 503);
  if (e?.code && ["40001", "40P01", "55P03"].includes(e.code)) return loyaltyJSON({ ok: false, reason: "loyalty-retry-required" }, 409);
  return loyaltyJSON({ ok: false, reason: "loyalty-purchase-failed" }, 500);
}
