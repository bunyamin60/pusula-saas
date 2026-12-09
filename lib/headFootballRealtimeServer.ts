import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { requireHeadFootball } from "@/lib/headFootballAccessServer";
import { getGuestModuleContext } from "@/lib/guestGameAccessServer";
import { VenueModuleError } from "@/lib/venueModulesServer";
import { parseFootballSnapshot, type FootballRoom } from "@/lib/headFootballRealtime";

export const FOOTBALL_TICKET_TTL_SECONDS = 45;
function signerConfig() {
  const ref = process.env.HEADFOOTBALL_REALTIME_PROJECT_REF;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secret = process.env.HEADFOOTBALL_REALTIME_JWT_SECRET;
  // This rollout is explicitly DEV-only; a Production deployment cannot mint.
  if (ref !== "hnepinhcquflinyxxdnj" || !url || new URL(url).hostname !== `${ref}.supabase.co` || !secret || secret.length < 32) throw new VenueModuleError("football-realtime-unconfigured", 503);
  return { url: new URL(url).origin, secret };
}
export function mintFootballTicket(input: { guestId: string; sessionId: string; room: FootballRoom; verificationExpiresAt: string }, now = Date.now()) {
  const { url, secret } = signerConfig();
  const iat = Math.floor(now / 1000), exp = Math.min(iat + FOOTBALL_TICKET_TTL_SECONDS, Math.floor(Date.parse(input.verificationExpiresAt) / 1000));
  if (!Number.isFinite(exp) || exp <= iat + 1) throw new VenueModuleError("football-verification-required", 403);
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({ iss: `${url}/auth/v1`, aud: "authenticated", role: "anon", sub: input.guestId, iat, exp, jti: randomUUID(),
    hf_scope: "headfootball-v1", hf_room: input.room.id, hf_epoch: input.room.epoch, hf_venue: input.room.venueId, hf_side: input.room.side, hf_session: input.sessionId });
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return { token: `${header}.${payload}.${signature}`, expiresAt: new Date(exp * 1000).toISOString() };
}

export async function footballRoomCommand(guestId: string, slug: string, b: Record<string, unknown>) {
  signerConfig();
  await requireHeadFootball(guestId, slug);
  const context = await getGuestModuleContext(guestId);
  if (context.venueSlug !== slug) throw new VenueModuleError("venue-mismatch", 403);
  let checkpoint = null;
  if (b.action === "checkpoint" || b.action === "finish") {
    const s = b.checkpoint as { match?: unknown; round?: unknown; seq?: unknown } | undefined;
    const match = parseFootballSnapshot(s?.match);
    if (!match || !Number.isSafeInteger(s?.seq) || Number(s?.seq) < 0 || !Number.isSafeInteger(s?.round) || Number(s?.round) < 1 || (b.action === "finish" && match.phase !== "finished")) throw new VenueModuleError("football-invalid-state", 400);
    checkpoint = { match, round: s!.round, seq: s!.seq };
  }
  const { data, error } = await getSupabaseAdmin().rpc("headfootball_room_command", {
    p_guest: guestId, p_session: context.sessionId, p_action: b.action,
    p_room: b.roomId ?? null, p_code: b.code ?? null, p_name: b.name ?? null, p_checkpoint: checkpoint,
  });
  if (error) {
    if (error.code === "P0001" && error.message === "football-verification-required") throw new VenueModuleError(error.message, 403);
    throw new VenueModuleError("football-rooms-unavailable", 503);
  }
  if (!data || typeof data !== "object") throw new VenueModuleError("football-rooms-unavailable", 503);
  if (data.error) throw new VenueModuleError(data.error, data.error === "football-rate-limited" ? 429 : data.error === "football-not-member" ? 403 : 409);
  if (b.action === "ticket" || b.action === "connect") {
    return { room: data.room, ...mintFootballTicket({ guestId, sessionId: context.sessionId, room: data.room, verificationExpiresAt: data.verificationExpiresAt }) };
  }
  return data as { room?: FootballRoom; rooms?: { id: string; code: string; host_name: string }[] };
}
