import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
const exports = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync("lib/customerVenueModulesClient.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports, fetch });
const valid = { ok: true, venueSlug: "test_sadakat_dev", modules: { gamesEnabled: true, loyaltyEnabled: true } };
const stale = [403, { ok: false, reason: "active_session_required" }];
const renewed = [200, { ok: true, table: { venueSlug: "test_sadakat_dev", venueVerified: false } }];
async function run(steps) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, ...options });
    assert.ok(steps.length, "unexpected extra request/retry");
    const [status, body] = steps.shift();
    return Response.json(body, { status });
  };
  const promise = exports.loadCustomerVenueModules("test_sadakat_dev", new AbortController().signal, request);
  return { promise, calls };
}
test("fresh context reads modules without touching session", async () => {
  const { promise, calls } = await run([[200, valid]]); assert.deepEqual(await promise, valid); assert.equal(calls.length, 1);
});
test("stale context awaits signed-cookie touch, then requires a successful module read", async () => {
  const { promise, calls } = await run([stale, renewed, [200, valid]]);
  assert.deepEqual(await promise, valid);
  assert.equal(calls.length, 3); assert.equal(calls[1].url, "/api/guest/session");
  assert.deepEqual(JSON.parse(calls[1].body), { tenantId: "test_sadakat_dev", action: "touch" });
});
for (const reason of ["venue-mismatch", "module-disabled", "guest-session-required"]) {
  test(`does not renew or bypass ${reason}`, async () => {
    const { promise, calls } = await run([[403, { reason }]]);
    await assert.rejects(promise); assert.equal(calls.length, 1);
  });
}
test("no table cannot be promoted to a module context", async () => {
  const { promise, calls } = await run([stale, [200, { ok: true, table: null }]]);
  await assert.rejects(promise, /table-qr-required/); assert.equal(calls.length, 2);
});
test("new guest is directed to QR without inventing a table", async () => {
  const { promise, calls } = await run([[401, { reason: "guest-session-required" }]]);
  await assert.rejects(promise, /table-qr-required/); assert.equal(calls.length, 1);
});
test("renewal cannot cross tenants", async () => {
  const { promise } = await run([stale, [200, { ok: true, table: { venueSlug: "other" } }]]);
  await assert.rejects(promise);
});
test("repeated stale denial is bounded to one renewal", async () => {
  const { promise, calls } = await run([stale, renewed, stale]);
  await assert.rejects(promise); assert.equal(calls.length, 3);
});
test("focus and visibility refresh do not overlap and unmount aborts", async () => {
  const effects = [], win = new Map(), doc = new Map(), requests = [];
  let now = 10000;
  const react = { createContext: () => ({ Provider: {} }), useContext: () => null,
    useState: (value) => [value, () => {}], useEffect: (effect) => effects.push(effect) };
  const provider = {};
  const window = { setTimeout, clearTimeout, addEventListener: (k, v) => win.set(k, v), removeEventListener: (k) => win.delete(k) };
  const document = { visibilityState: "visible", addEventListener: (k, v) => doc.set(k, v), removeEventListener: (k) => doc.delete(k) };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync("components/GuestModuleProvider.tsx", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports: provider, AbortController, window, document, Date: { now: () => now },
    require: (name) => name === "react" ? react : name === "react/jsx-runtime" ? { jsx: () => ({}) } : {
      loadCustomerVenueModules: (_tenant, signal) => new Promise((resolve) => requests.push({ signal, resolve })),
    } });
  provider.GuestModuleProvider({ tenantId: "test_sadakat_dev", children: null });
  const cleanup = effects[0]();
  win.get("focus")(); doc.get("visibilitychange")(); assert.equal(requests.length, 1);
  requests[0].resolve(valid); await new Promise(setImmediate);
  win.get("focus")(); assert.equal(requests.length, 1);
  now += 6000; doc.get("visibilitychange")(); assert.equal(requests.length, 2);
  cleanup(); assert.equal(requests[1].signal.aborted, true);
  assert.equal(win.size + doc.size, 0);
  requests[1].resolve(valid); await new Promise(setImmediate);
});
