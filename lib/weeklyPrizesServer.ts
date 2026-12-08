import "server-only";
import { createHash } from "node:crypto";
import { getMerchantAuthState } from "@/lib/merchantAuth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { sanitizeTenantId } from "@/lib/tenant";

export class WeeklyError extends Error {
  constructor(public reason: string, public status: number) { super(reason); }
}
export const weeklyJSON = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
export const hashWeeklyCode = (code: string) => createHash("sha256").update(`arada-weekly-prize:v1:${code}`).digest("hex");
export function requireWeeklyWrite(request: Request) {
  if (request.headers.get("origin") !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site") throw new WeeklyError("invalid-origin",403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new WeeklyError("json-required",415);
}
export async function weeklyOwnerContext(request: Request) {
  const slug = sanitizeTenantId(new URL(request.url).searchParams.get("venue"))?.toLowerCase();
  if (!slug) throw new WeeklyError("weekly-invalid-request",400);
  const client = await createServerSupabaseClient();
  const auth = await getMerchantAuthState(slug,client);
  if (auth.status !== "authorized") throw new WeeklyError(auth.status,auth.status === "unauthenticated" ? 401 : 403);
  const {data,error} = await client.from("venue_members").select("id").eq("venue_id",auth.access.venue.id).eq("user_id",auth.access.userId).eq("role","owner").maybeSingle();
  if (error) throw new WeeklyError("weekly-unavailable",503);
  if (!data?.id) throw new WeeklyError("weekly-owner-required",403);
  return {client,memberId:data.id as string};
}
export function weeklyFailure(error: unknown) {
  if (error instanceof WeeklyError) return weeklyJSON({ok:false,reason:error.reason},error.status);
  const e = error as {code?:string;message?:string};
  const statuses: Record<string,number> = {
    "weekly-owner-required":403,"weekly-games-required":403,"weekly-session-required":403,"weekly-player-auth-required":401,
    "weekly-invalid-request":400,"weekly-invalid-code":400,"weekly-prize-not-found":404,"weekly-prize-used":409,
    "weekly-idempotency-conflict":409,"weekly-code-throttled":429,"module-settings-unavailable":503,"weekly-prize-expired":409,
  };
  if (e?.code === "P0001" && e.message && statuses[e.message]) return weeklyJSON({ok:false,reason:e.message},statuses[e.message]);
  if (e?.code && ["40001","40P01","55P03","23505"].includes(e.code)) return weeklyJSON({ok:false,reason:"weekly-retry-required"},409);
  return weeklyJSON({ok:false,reason:"weekly-unavailable"},503);
}
