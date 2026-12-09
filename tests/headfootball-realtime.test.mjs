import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as crypto from "node:crypto";
import ts from "typescript";
function load(file, deps = {}, extras = {}) {
  const source = fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  vm.runInNewContext(outputText, { exports, Buffer, URL, Request, Response, ...extras, require(n) { assert.ok(n in deps, "Unexpected dependency " + n); return deps[n]; } });
  return exports;
}
const physics = load("lib/headFootballPhysics.ts"), wire = load("lib/headFootballRealtime.ts", { "@/lib/headFootballPhysics": physics });
class ModuleError extends Error { constructor(reason, status) { super(reason); this.reason = reason; this.status = status; } }
const guest = crypto.randomUUID(), session = crypto.randomUUID();
const room = { id: crypto.randomUUID(), venueId: crypto.randomUUID(), epoch: crypto.randomUUID(), side: 1 };
function server(opts = {}) {
  const calls = [], key = crypto.randomBytes(32).toString("hex");
  const environment = { NEXT_PUBLIC_SUPABASE_URL: "https://hnepinhcquflinyxxdnj.supabase.co", HEADFOOTBALL_REALTIME_PROJECT_REF: "hnepinhcquflinyxxdnj", HEADFOOTBALL_REALTIME_JWT_SECRET: key, ...opts.env };
  const api = load("lib/headFootballRealtimeServer.ts", { "server-only": {}, "node:crypto": crypto, "@/lib/supabaseAdmin": { getSupabaseAdmin: () => ({ rpc: async (n, a) => { calls.push(a); return { data: opts.error ? { error: opts.error } : { room, verificationExpiresAt: new Date(Date.now() + 60000).toISOString() }, error: opts.rpcError }; } }) },
    "@/lib/headFootballAccessServer": { requireHeadFootball: async () => { if (opts.deny) throw new ModuleError("game-disabled", 403); } }, "@/lib/guestGameAccessServer": { getGuestModuleContext: async () => ({ sessionId: session, venueSlug: "test_cafe" }) }, "@/lib/venueModulesServer": { VenueModuleError: ModuleError }, "@/lib/headFootballRealtime": wire }, { process: { env: environment } });
  return { ...api, key, calls };
}
test("45-second signed anon ticket binds cookie guest, session, venue, room, side and epoch", () => {
  const f = server(), now = Date.now();
  const t = f.mintFootballTicket({ guestId: guest, sessionId: session, room, verificationExpiresAt: new Date(now + 120000).toISOString() }, now);
  const [h, p, sig] = t.token.split("."), b = JSON.parse(Buffer.from(p, "base64url"));
  assert.equal(sig, crypto.createHmac("sha256", f.key).update(h + "." + p).digest("base64url"));
  assert.equal(b.role, "anon"); assert.equal(b.sub, guest); assert.equal(b.hf_session, session); assert.equal(b.hf_venue, room.venueId); assert.equal(b.hf_room, room.id); assert.equal(b.hf_epoch, room.epoch); assert.equal(b.hf_side, 1); assert.equal(b.exp - b.iat, 45);
  assert.equal(b.email, undefined); assert.equal(b.auth_user_id, undefined); assert.equal(b.service_role, undefined);
});
test("ticket cannot outlive location verification and no expired proof can mint", () => {
  const f = server(), now = Date.now(), proof = new Date(now + 9000).toISOString();
  const b = JSON.parse(Buffer.from(f.mintFootballTicket({ guestId: guest, sessionId: session, room, verificationExpiresAt: proof }, now).token.split('.')[1], 'base64url'));
  assert.ok(b.exp * 1000 <= Date.parse(proof));
  assert.throws(() => f.mintFootballTicket({ guestId: guest, sessionId: session, room, verificationExpiresAt: new Date(now - 1).toISOString() }, now), /football-verification-required/);
});
test("Production URL, missing key or unknown project fail closed", () => {
  for (const env of [{ NEXT_PUBLIC_SUPABASE_URL: "https://zuuvqxcksbcnllumxprr.supabase.co" }, { HEADFOOTBALL_REALTIME_PROJECT_REF: "other" }, { HEADFOOTBALL_REALTIME_JWT_SECRET: "" }]) {
    assert.throws(() => server({ env }).mintFootballTicket({ guestId: guest, sessionId: session, room, verificationExpiresAt: "2099-01-01" }), /football-realtime-unconfigured/);
  }
});
test("server supplies the session and guest; caller scopes cannot override RPC authority", async () => {
  const f = server(); await f.footballRoomCommand(guest, "test_cafe", { action: "ticket", roomId: room.id, guestId: "forged", sessionId: "forged" });
  assert.equal(f.calls[0].p_guest, guest); assert.equal(f.calls[0].p_session, session);
  await assert.rejects(f.footballRoomCommand(guest, "other_cafe", { action: "ticket", roomId: room.id }), /venue-mismatch/);
});
test("module denial and DB verification denial have no ticket fallback", async () => {
  await assert.rejects(server({ deny: true }).footballRoomCommand(guest, "test_cafe", { action: "ticket" }), /game-disabled/);
  await assert.rejects(server({ rpcError: { code: "P0001", message: "football-verification-required" } }).footballRoomCommand(guest, "test_cafe", { action: "ticket" }), /football-verification-required/);
});
test("snapshots reject NaN, unbounded physics, score strings and side injection", () => {
  const s = physics.startFootballMatch(); assert.ok(wire.parseFootballSnapshot(s));
  for (const changed of [{ ...s, remaining: Infinity }, { ...s, scores: ["999", 0] }, { ...s, players: [] }, { ...s, ball: { ...s.ball, x: 1e9 } }, { ...s, phase: "reward" }]) assert.equal(wire.parseFootballSnapshot(changed), null);
  assert.equal(wire.parseFootballControls({ left: true, right: false, jump: false, kick: false, side: 0 }), null);
  const parsed = wire.parseFootballSnapshot({ ...s, trusted: true, venueId: "other" }); assert.equal(parsed.trusted, undefined); assert.equal(parsed.venueId, undefined);
});
function endpoint(options = {}) {
  const calls = [];
  const route = load("app/api/headfootball/rooms/route.ts", { "@/lib/deviceCookie": { resolveDevice: async () => ({ id: guest, fresh: !!options.fresh }) }, "@/lib/headFootballRealtimeServer": { footballRoomCommand: async (...a) => { calls.push(a); return { rooms: [] }; } }, "@/lib/guestGameAccessServer": { gameModuleErrorResponse: () => null }, "@/lib/tenant": { sanitizeTenantId: s => typeof s === "string" && /^[a-z_]{2,64}$/.test(s) ? s : null } });
  return { calls, request: (body, origin = "https://dev.example") => route.POST(new Request("https://dev.example/api/headfootball/rooms", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) })) };
}
test("route rejects client identity, privilege and tenant overrides, missing cookie, cross-origin and oversized input", async () => {
  for (const field of ["guestId", "sessionId", "venueId", "side", "role", "verified", "token", "auth_user_id"]) { const f = endpoint(); assert.equal((await f.request({ tenant: "test_cafe", action: "list", [field]: "forged" })).status, 400); assert.equal(f.calls.length, 0); }
  assert.equal((await endpoint({ fresh: true }).request({ tenant: "test_cafe", action: "list" })).status, 401);
  assert.equal((await endpoint().request({ tenant: "test_cafe", action: "list" }, "https://evil.example")).status, 403);
  assert.equal((await endpoint().request({ tenant: "test_cafe", action: "create", name: "X".repeat(13000) })).status, 413);
});
test("dedicated transport never touches merchant/Google auth or economy clients", () => {
  const source = fs.readFileSync(new URL('../lib/headFootballTransport.ts', import.meta.url), 'utf8');
  assert.match(source, /private: true/); assert.match(source, /persistSession: false/); assert.match(source, /realtime\.setAuth/);
  assert.doesNotMatch(source, /signIn|signOut|setSession|localStorage|sessionStorage|from ["']@\/lib\/(supabase["']|economy|playReward)/);
});
