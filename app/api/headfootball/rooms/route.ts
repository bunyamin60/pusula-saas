import { resolveDevice } from "@/lib/deviceCookie";
import { footballRoomCommand } from "@/lib/headFootballRealtimeServer";
import { gameModuleErrorResponse } from "@/lib/guestGameAccessServer";
import { sanitizeTenantId } from "@/lib/tenant";

export async function POST(request: Request) {
  const json = (b: unknown, status = 200) => Response.json(b, { status, headers: { "Cache-Control": "private, no-store" } });
  try {
    if (request.headers.get("origin") !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site") return json({ ok: false, reason: "invalid-origin" }, 403);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return json({ ok: false, reason: "json-required" }, 415);
    const reader = request.body?.getReader(); if (!reader) return json({ ok: false, reason: "invalid-request" }, 400);
    const chunks: Uint8Array[] = []; let bytes = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > 12000) { await reader.cancel(); return json({ ok: false, reason: "request-too-large" }, 413); } chunks.push(value); }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, reason: "invalid-request" }, 400);
    const slug = typeof body.tenant === "string" ? sanitizeTenantId(body.tenant)?.toLowerCase() : null;
    const allowed: Record<string, string[]> = {
      list: [], create: ["name"], join: ["roomId", "code", "name"], status: ["roomId"],
      ticket: ["roomId"], connect: ["roomId"], ready: ["roomId"], start: ["roomId"], rematch: ["roomId"], leave: ["roomId"], checkpoint: ["roomId", "checkpoint"], finish: ["roomId", "checkpoint"],
    };
    if (!slug || typeof body.action !== "string" || !Object.hasOwn(allowed, body.action) || Object.keys(body).some(k => !["tenant", "action", ...allowed[body.action]].includes(k))) return json({ ok: false, reason: "invalid-request" }, 400);
    if (body.roomId !== undefined && (typeof body.roomId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.roomId))) return json({ ok: false, reason: "invalid-room" }, 400);
    if (body.code !== undefined && (typeof body.code !== "string" || !/^\d{6}$/.test(body.code))) return json({ ok: false, reason: "invalid-code" }, 400);
    if (body.name !== undefined && (typeof body.name !== "string" || body.name.trim().length < 1 || body.name.length > 32 || /[\x00-\x1f\x7f]/.test(body.name))) return json({ ok: false, reason: "invalid-name" }, 400);
    if (!["list", "create", "join"].includes(body.action) && !body.roomId) return json({ ok: false, reason: "invalid-room" }, 400);
    const device = await resolveDevice(request);
    if (device.fresh) return json({ ok: false, reason: "guest-session-required" }, 401);
    return json({ ok: true, ...await footballRoomCommand(device.id, slug, body) });
  } catch (e) {
    if (e instanceof SyntaxError) return json({ ok: false, reason: "invalid-request" }, 400);
    return gameModuleErrorResponse(e) ?? json({ ok: false, reason: "football-rooms-unavailable" }, 503);
  }
}
