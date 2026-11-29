import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as nodeCrypto from "node:crypto";

function load(file, dependencies = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, Response, URL, process: { env: { ECONOMY_COOKIE_SECRET: "fixture-only-secret" } },
    require(name) {
      if (!(name in dependencies)) throw Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}
const codeContract = load("lib/loyaltyCode.ts");
const codeServer = load("lib/loyaltyCodeServer.ts", { "server-only": {}, "node:crypto": nodeCrypto, "@/lib/loyaltyCode": codeContract });
const contract = load("lib/loyaltyPurchase.ts", { "@/lib/loyaltyCode": codeContract });
const customerCode = "012345";
const key = "22222222-2222-4222-8222-222222222222";
const member = "33333333-3333-4333-8333-333333333333";
const valid = { customerCode, expectedCampaignModel: "PER_PURCHASE", idempotencyKey: key, purchaseReference: "Receipt A", eligibleItemCount: 3, ownerConfirmed: true };

function fixture(options = {}) {
  const calls = [], reads = [];
  let authReads = 0;
  const client = {
    auth: { async getClaims() {
      authReads++;
      return { data: options.anonymous ? null : { claims: { sub: "owner-a" } }, error: null };
    } },
    from(table) {
      const filters = {}; let selected;
      const query = {
        select(value) { selected = value; return query; },
        eq(k, v) { filters[k] = v; return query; },
        async maybeSingle() {
          reads.push({ table, filters, selected });
          if (table === "venues") return { data: filters.slug === "venue_a" && !options.inactive
            ? { id: "venue-a", slug: "venue_a", name: "Venue A", is_active: true } : null, error: null };
          assert.equal(table, "venue_members");
          assert.equal(filters.venue_id, "venue-a"); assert.equal(filters.user_id, "owner-a");
          if (selected === "role") return { data: options.customer ? null : { role: options.role ?? "owner" }, error: null };
          assert.equal(selected, "id"); assert.equal(filters.role, "owner");
          return { data: options.revoked ? null : { id: member }, error: options.membershipError ? { code: "fixture-error" } : null };
        },
      };
      return query;
    },
    async rpc(name, args) {
      calls.push({ name, args });
      assert.ok(["award_loyalty_stamp_with_code", "preview_loyalty_customer_code"].includes(name));
      assert.equal(args.p_venue_member_id, member);
      assert.equal(args.p_code_hash, codeServer.hashLoyaltyCode(customerCode, "venue_a"));
      if (name === "preview_loyalty_customer_code") return options.rpcError ? { data: null, error: options.rpcError } : { data: { ok: true, customerName: "Test", campaignModel: "PER_PURCHASE", stampGoal: 6, balance: 0, expiresAt: "2030-01-01" }, error: null };
      assert.equal(args.p_idempotency_key, key);
      assert.equal(args.p_purchase_reference, "purchase:"+key);
      assert.equal(Object.keys(args).sort().join(","),
        ["p_venue_member_id", "p_code_hash", "p_idempotency_key", "p_purchase_reference", "p_eligible_item_count", "p_expected_campaign_model"].sort().join(","));
      return options.rpcError ? { data: null, error: options.rpcError } : {
        data: options.emptyResult ? null : { ok: true, duplicate: options.duplicate ?? false,
          stamps_awarded: options.model === "PER_ITEM" ? args.p_eligible_item_count : 1,
          campaign_model: options.model ?? "PER_PURCHASE", quantity_source: "owner_declared" }, error: null,
      };
    },
  };
  const merchant = load("lib/merchantAuth.ts", {
    "@/lib/supabase/server": { createServerSupabaseClient: async () => client },
  });
  const server = load("lib/merchantLoyaltyServer.ts", {
    "server-only": {}, "@/lib/merchantAuth": merchant,
    "@/lib/supabase/server": { createServerSupabaseClient: async () => client },
    "@/lib/tenant": { sanitizeTenantId: (s) => s && /^[a-z0-9_]+$/.test(s) ? s : null },
  });
  const dependencies = { "@/lib/loyaltyPurchase": contract, "@/lib/loyaltyCode": codeContract,
    "@/lib/loyaltyCodeServer": codeServer, "@/lib/merchantLoyaltyServer": server };
  const route = load("app/api/merchant/loyalty/stamps/route.ts", dependencies);
  const preview = load("app/api/merchant/loyalty/customer/route.ts", dependencies);
  function request(body = valid, init = {}) {
    const headers = { "Content-Type": "application/json", Origin: "http://localhost:3012", ...init.headers };
    for (const [k, v] of Object.entries(headers)) if (v === null) delete headers[k];
    return (init.preview ? preview : route).POST(new Request(`http://localhost:3012/api/merchant/loyalty/stamps?${init.query ?? "venue=venue_a"}`, {
      method: "POST", headers, body: init.rawBody ?? JSON.stringify(body),
    }));
  }
  return { request, calls, reads, server, get authReads() { return authReads; } };
}
for (const model of ["PER_ITEM", "PER_PURCHASE"]) {
  test(`${model}: owner SSR client forwards declared quantity, never model or computed stamp delta`, async () => {
    const f = fixture({ model });
    const response = await f.request({ ...valid, purchaseReference: " Receipt A ", expectedCampaignModel: model });
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store");
    const result = await response.json();
    assert.equal(result.stamps_awarded, model === "PER_ITEM" ? 3 : 1);
    assert.equal(result.quantity_source, "owner_declared");
    assert.equal(f.calls[0].args.p_eligible_item_count, 3);
  });
}
for (const qty of [0, -1, 21, 1.5, "3", null, true, 1e100, undefined]) {
  test(`forged or invalid quantity rejected without invoking RPC: ${String(qty)}`, async () => {
    const f = fixture(); assert.equal((await f.request({ ...valid, eligibleItemCount: qty })).status, 400);
    assert.equal(f.calls.length, 0);
  });
}
test("maximum eligible quantity is allowed, with integer-only server contract", async () => {
  const f = fixture({ model: "PER_ITEM" });
  assert.equal((await f.request({ ...valid, eligibleItemCount: contract.MAX_LOYALTY_ITEMS_PER_PURCHASE, expectedCampaignModel: "PER_ITEM" })).status, 200);
  assert.equal(f.calls[0].args.p_eligible_item_count, 20);
});
for (const field of ["playerAccountId", "venueId", "tenantId", "actorUserId", "venueMemberId", "campaignModel", "stampGoal", "stampDelta", "package", "amount"]) {
  test(`client cannot supply authority/computation field: ${field}`, async () => {
    const f = fixture(); assert.equal((await f.request({ ...valid, [field]: "forged" })).status, 400);
    assert.equal(f.calls.length, 0);
  });
}
for (const patch of [{ ownerConfirmed: false }, { ownerConfirmed: "true" }, { ownerConfirmed: undefined },
  { idempotencyKey: undefined }, { idempotencyKey: "fake" }, { purchaseReference: " " },
  { purchaseReference: "x".repeat(121) }, { playerAccountId: "invalid" }]) {
  test(`mandatory confirmation/identity/reference validation: ${JSON.stringify(patch)}`, async () => {
    const f = fixture(); assert.equal((await f.request({ ...valid, ...patch })).status, 400);
    assert.equal(f.calls.length, 0);
  });
}
for (const [options, status] of [[{ anonymous: true }, 401], [{ customer: true }, 403],
  [{ role: "manager" }, 403], [{ role: "staff" }, 403], [{ inactive: true }, 403],
  [{ revoked: true }, 403], [{ membershipError: true }, 503]]) {
  test(`owner-only request authorization: ${JSON.stringify(options)}`, async () => {
    const f = fixture(options); assert.equal((await f.request()).status, status); assert.equal(f.calls.length, 0);
  });
}
for (const query of ["venue=venue_b", "venue=../other", ""]) {
  test(`foreign/invalid/missing venue cannot redirect an award: ${query}`, async () => {
    const f = fixture(); assert.ok([400, 403].includes((await f.request(valid, { query })).status));
    assert.equal(f.calls.length, 0);
  });
}
for (const headers of [{ Origin: "https://other.example" }, { Origin: null }, { Origin: "null" },
  { Origin: "http://localhost:3013" }, { Origin: "http://localhost:3012", "Sec-Fetch-Site": "cross-site" },
  { Origin: "https://other.example", "X-Forwarded-Host": "other.example", "X-Forwarded-Proto": "https" }]) {
  test(`cross-origin or missing origin rejected before auth/write: ${JSON.stringify(headers)}`, async () => {
    const f = fixture(); assert.equal((await f.request(valid, { headers })).status, 403);
    assert.equal(f.authReads, 0); assert.equal(f.calls.length, 0);
  });
}
test("non-JSON and malformed JSON are controlled failures", async () => {
  const f = fixture();
  assert.equal((await f.request(valid, { headers: { "Content-Type": "text/plain" } })).status, 415);
  assert.equal((await f.request(valid, { rawBody: "{" })).status, 400);
  assert.equal(f.calls.length, 0);
});
for (const [reason, status] of [["loyalty-module-disabled", 403], ["loyalty-owner-required", 403],
  ["loyalty-self-award-forbidden", 403], ["loyalty-invalid-quantity", 400],
  ["loyalty-player-not-found", 404], ["loyalty-idempotency-conflict", 409], ["loyalty-purchase-conflict", 409],
  ["module-settings-unavailable", 503], ["loyalty-settings-unavailable", 503]]) {
  test(`atomic DB rejection survives API preflight: ${reason}`, async () => {
    const response = await fixture({ rpcError: { code: "P0001", message: reason } }).request();
    assert.equal(response.status, status); assert.equal((await response.json()).reason, reason);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  });
}
for (const code of ["PGRST202", "42883", "42P01", "42703"]) {
  test(`pending/missing schema fails closed without legacy RPC fallback: ${code}`, async () => {
    const f = fixture({ rpcError: { code, message: "sensitive database detail" } });
    const response = await f.request(); assert.equal(response.status, 503);
    assert.equal(f.calls.length, 1); assert.doesNotMatch(await response.text(), /sensitive/);
  });
}
test("duplicate receipt is returned unchanged, never retried by the API", async () => {
  const f = fixture({ duplicate: true }); const response = await f.request();
  assert.equal(response.status, 200); assert.equal((await response.json()).duplicate, true); assert.equal(f.calls.length, 1);
});
test("unexpected DB errors are sanitized and transient conflicts require an explicit safe retry", async () => {
  const failed = await fixture({ rpcError: { code: "XX000", message: "private database detail" } }).request();
  assert.equal(failed.status, 500); assert.doesNotMatch(await failed.text(), /private database/);
  for (const code of ["40001", "40P01", "55P03"]) {
    const f = fixture({ rpcError: { code } }); const response = await f.request();
    assert.equal(response.status, 409); assert.equal((await response.json()).reason, "loyalty-retry-required");
    assert.equal(f.calls.length, 1);
  }
});

for (const options of [{}, { anonymous: true }, { role: "staff" }, { customer: true }]) {
  test(`code preview is owner-only and exposes no stable account ID: ${JSON.stringify(options)}`, async () => {
    const f = fixture(options);
    const response = await f.request({ customerCode: customerCode.toLowerCase().match(/.{3}/g).join("-") }, { preview: true });
    assert.equal(response.status, options.anonymous ? 401 : options.role || options.customer ? 403 : 200);
    const result = await response.json();
    assert.equal(result.playerAccountId, undefined); assert.equal(result.player_account_id, undefined);
  });
}
test("preview rejects ID injection and cross-origin requests without consuming a code", async () => {
  const f = fixture();
  assert.equal((await f.request({ customerCode, playerAccountId: "forged" }, { preview: true })).status, 400);
  assert.equal((await f.request({ customerCode }, { preview: true, headers: { Origin: "https://other.example" } })).status, 403);
  assert.equal(f.calls.length, 0);
});
test("account-ID based legacy earning body is no longer an accepted public API input", async () => {
  const f = fixture();
  const { customerCode: _, expectedCampaignModel: __, ...rest } = valid;
  void _; void __;
  assert.equal((await f.request({ ...rest, playerAccountId: "11111111-1111-4111-8111-111111111111" })).status, 400);
  assert.equal(f.calls.length, 0);
});
for (const [reason, status] of [["loyalty-code-invalid", 400], ["loyalty-code-used", 409],
  ["loyalty-player-session-required", 403], ["loyalty-campaign-changed", 409]]) {
  test(`code/preview failure is preserved by the grant API: ${reason}`, async () => {
    const response = await fixture({ rpcError: { code: "P0001", message: reason } }).request();
    assert.equal(response.status, status);
  });
}
function customerFixture(options = {}) {
  const calls = [];
  const cookieGuest = "44444444-4444-4444-8444-444444444444";
  const route = load("app/api/guest/loyalty/code/route.ts", {
    "@/lib/deviceCookie": { resolveDevice: async () => ({ id: cookieGuest, fresh: options.fresh ?? false }) },
    "@/lib/playerAccountServer": { resolvePlayerSession: async (_request, guest) => {
      assert.equal(guest, cookieGuest); return options.playerSession ? { sessionId: "server-session" } : null;
    } },
    "@/lib/loyaltyCodeServer": codeServer, "@/lib/merchantLoyaltyServer": fixture().server,
    "@/lib/tenant": { sanitizeTenantId: (s) => s === "venue_a" ? s : null },
    "@/lib/supabaseAdmin": { getSupabaseAdmin: () => ({ async rpc(name, args) {
      calls.push(args); assert.equal(name, "issue_loyalty_customer_code"); assert.equal(args.p_guest_id, cookieGuest);
      assert.equal(args.p_venue_slug, "venue_a"); assert.match(args.p_code_hash, /^[0-9a-f]{64}$/);
      assert.equal(args.p_player_session_id, options.playerSession ? "server-session" : null);
      return options.rpcError ? { data: null, error: options.rpcError } : { data: { ok: true, expires_at: "2030-01-01" }, error: null };
    } }) },
  });
  return { calls, request(body = { tenantId: "venue_a" }, origin = "http://localhost:3012") {
    return route.POST(new Request("http://localhost:3012/api/guest/loyalty/code", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  } };
}
for (const playerSession of [false,true]) test(`customer code uses signed cookie and separate player session: ${playerSession}`, async () => {
  const f = customerFixture({ playerSession }); const response = await f.request();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json(); assert.match(body.code, /^[0-9]{6}$/);
  assert.equal(f.calls[0].p_code_hash, codeServer.hashLoyaltyCode(body.code, "venue_a")); assert.equal(body.playerAccountId, undefined);
});
test("customer cannot select guest/player/expiry or issue with a new unsigned identity", async () => {
  for (const field of ["guestId", "playerAccountId", "expiresAt", "playerSessionId"]) {
    const f = customerFixture(); assert.equal((await f.request({ tenantId: "venue_a", [field]: "forged" })).status, 400);
    assert.equal(f.calls.length,0);
  }
  const f=customerFixture({fresh:true});assert.equal((await f.request()).status,401);assert.equal(f.calls.length,0);
  assert.equal((await customerFixture().request(undefined,"https://other.example")).status,403);
});
test("customer issuance cannot fall back when schema/session/module checks reject", async()=>{
  for(const [error,status] of [[{code:"PGRST202"},503],[{code:"P0001",message:"loyalty-player-session-required"},403],
    [{code:"P0001",message:"loyalty-module-disabled"},403],[{code:"P0001",message:"loyalty-code-throttled"},429]]) {
    assert.equal((await customerFixture({rpcError:error}).request()).status,status);
  }
});
