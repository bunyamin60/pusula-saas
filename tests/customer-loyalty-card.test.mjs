import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

function load(file, dependencies = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, Response, URL, crypto,
    require(name) {
      if (name === "react") return React;
      if (name === "react/jsx-runtime") return jsx;
      if (!(name in dependencies)) throw Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}
const contracts = load("lib/venueModules.ts");
const modules = load("lib/venueModulesServer.ts", { "server-only": {}, "@/lib/venueModules": contracts });
class MockResponse extends Response {
  static json(body, options) {
    return new MockResponse(JSON.stringify(body), {
      ...options, headers: { ...options?.headers, "Content-Type": "application/json" },
    });
  }
}
const guest = "11111111-1111-4111-8111-111111111111";
function fixture(options = {}) {
  const reads = [];
  const client = {
    async rpc(name, args) {
      assert.equal(name, "get_guest_module_context");
      assert.equal(args.p_guest_id, guest);
      return options.contextMissing ? { error: { code: "PGRST202" } } : {
        data: options.stale || options.inactive ? [] : [{ venue_id: "venue-a", venue_slug: "venue_a", session_id: "session-a" }], error: null,
      };
    },
    from(table) {
      const filters = {};
      const query = {
        select() { return query; },
        eq(k, v) { filters[k] = v; return query; },
        async maybeSingle() {
          reads.push(table);
          assert.equal(filters[table === "venues" ? "id" : "venue_id"], "venue-a");
          if (table === "venue_module_settings") return {
            data: options.rowMissing ? null : { venue_id: "venue-a", package: options.package ?? "games", loyalty_enabled: options.loyalty ?? false },
            error: options.moduleSchemaMissing ? { code: "PGRST205" } : null,
          };
          if (table === "venues") {
            assert.equal(filters.is_active, true);
            return { data: options.inactive ? null : { name: "Venue A" }, error: null };
          }
          assert.equal(table, "venue_loyalty_settings");
          return { data: options.cardSettings ?? null, error: options.cardError ? { code: options.cardError } : null };
        },
      };
      return query;
    },
  };
  const gate = load("lib/guestGameAccessServer.ts", {
    "server-only": {}, "next/server": { NextResponse: MockResponse },
    "@/lib/supabaseAdmin": { getSupabaseAdmin: () => client }, "@/lib/venueModulesServer": modules,
  });
  const service = load("lib/customerVenueModulesServer.ts", {
    "server-only": {}, "@/lib/guestGameAccessServer": gate,
    "@/lib/supabaseAdmin": { getSupabaseAdmin: () => client },
    "@/lib/venueModules": contracts, "@/lib/venueModulesServer": modules,
  });
  const route = load("app/api/guest/modules/route.ts", {
    "next/server": { NextResponse: MockResponse },
    "@/lib/deviceCookie": { resolveDevice: async () => ({ id: guest, fresh: options.unsigned ?? false }) },
    "@/lib/customerVenueModulesServer": service, "@/lib/guestGameAccessServer": gate,
    "@/lib/tenant": { sanitizeTenantId: (s) => /^[a-z0-9_]+$/.test(s) ? s : null },
  });
  return { reads, service, route, async request(query = "tenant=venue_a") {
    return route.GET(new Request(`http://localhost/api/guest/modules?${query}`));
  } };
}

for (const [packageName, loyalty, gamesEnabled, loyaltyEnabled] of [
  ["games", false, true, false], ["games", true, true, true], ["loyalty", false, false, true],
]) {
  test(`server resolves ${packageName}/loyalty=${loyalty}; never fabricates a real balance`, async () => {
    const f = fixture({ package: packageName, loyalty });
    const response = await f.request("tenant=venue_a&package=games&loyaltyEnabled=true&guestId=other&venueId=other&stampCount=999");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const data = await response.json();
    assert.equal(data.modules.gamesEnabled, gamesEnabled);
    assert.equal(data.modules.loyaltyEnabled, loyaltyEnabled);
    assert.equal(data.loyaltyCard, undefined);
    assert.deepEqual(f.reads, ["venue_module_settings"]);
  });
}
for (const [options, status] of [
  [{ unsigned: true }, 401], [{ stale: true }, 403], [{ contextMissing: true }, 503],
  [{ moduleSchemaMissing: true }, 503], [{ rowMissing: true }, 503],
  [{ package: "forged", loyalty: true }, 503], [{ package: "loyalty", inactive: true }, 403],
]) {
  test(`module/card access fails closed: ${JSON.stringify(options)}`, async () => {
    const response = await fixture(options).request();
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.loyaltyCard, undefined);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  });
}
test("another venue slug is not a source of authority", async () => {
  const f = fixture({ package: "loyalty" });
  assert.equal((await f.request("tenant=venue_b")).status, 403);
  assert.deepEqual(f.reads, []);
});
test("navigation metadata stays available without private card schema and exposes no balance", async () => {
  const f = fixture({ package: "loyalty", cardError: "PGRST205" });
  const result = await f.service.getCustomerVenueModules(guest, "venue_a");
  assert.equal(result.modules.loyaltyEnabled, true);
  assert.equal(result.loyaltyCard, undefined);
  assert.deepEqual(f.reads, ["venue_module_settings"]);
});

function renderHome(data, failed = false) {
  const text = (s) => function TestLabel() { return React.createElement("p", null, s); };
  const { CustomerHome } = load("components/CustomerHome.tsx", {
    "@/components/DigitalLoyaltyCard": { DigitalLoyaltyCard: text("Dijital Sadakat Kartı") },
    "@/components/GuestDock": { GuestDock: text("DOCK") },
    "@/components/GuestModuleProvider": { useGuestModules: () => ({ data, failed, retry() {} }) },
    "@/components/Landing": { Landing: text("GAMES_LANDING") },
    "@/components/LoadingScreen": { LoadingScreen: ({ message }) => React.createElement("p", null, message) },
    "@/components/PhoneShell": { PhoneShell: ({ children }) => React.createElement("div", null, children) },
  });
  return renderToStaticMarkup(React.createElement(CustomerHome, { view: "welcome", onEnterLobby() {}, onBackWelcome() {} }));
}
test("loyalty-only home opens directly on card, without game/welcome screen", () => {
  const html = renderHome({ modules: { gamesEnabled: false, loyaltyEnabled: true } });
  assert.match(html, /Dijital Sadakat Kartı/);
  assert.doesNotMatch(html, /GAMES_LANDING/);
});
test("games with loyalty disabled keep game entry, without card", () => {
  const html = renderHome({ modules: { gamesEnabled: true, loyaltyEnabled: false } });
  assert.match(html, /GAMES_LANDING/);
  assert.doesNotMatch(html, /Dijital Sadakat Kartı/);
});
test("unavailable entitlements show controlled error, never card or games", () => {
  const html = renderHome(null, true);
  assert.match(html, /doğrulanamıyor/);
  assert.doesNotMatch(html, /GAMES_LANDING|Dijital Sadakat Kartı/);
});

for (const [gamesEnabled, loyaltyEnabled, expected] of [
  [true, true, ["Oyunlar", "Skorlar", "Damgalar", "Profil"]],
  [true, false, ["Oyunlar", "Skorlar", "Profil"]], [false, true, ["Damgalar", "Profil"]],
]) {
  test(`dock reflects server-provided modules: games=${gamesEnabled}, loyalty=${loyaltyEnabled}`, () => {
    const { GuestDock } = load("components/GuestDock.tsx", {
      "next/navigation": { usePathname: () => "/venue_a", useRouter: () => ({ push() {} }) },
      "@/components/DuelProvider": { useDuel: () => ({ tenantId: "venue_a" }) },
      "@/components/GuestModuleProvider": { useGuestModules: () => ({ data: { modules: { gamesEnabled, loyaltyEnabled } } }) },
      "@/components/GuestAvatarImage": { GuestAvatarImage: () => null },
      "@/config/tenant.config": { tenantConfig: { copy: { landing: { dock: { games: "Oyunlar", events: "Skorlar", surveys: "Damgalar", profile: "Profil" } } } } },
      "@/lib/customerProfile": { readCustomerProfile: () => null },
      "@/lib/guestAvatars": { isGuestAvatarUrl: () => false },
      "@/lib/venueHome": { readLobbyTab: () => "surveys", writeLobbyTab() {}, writeVenueHomeView() {}, LOBBY_TAB_EVENT: "test" },
    });
    const html = renderToStaticMarkup(React.createElement(GuestDock));
    for (const label of ["Oyunlar", "Skorlar", "Damgalar", "Profil"]) {
      assert.equal(html.includes(label), expected.includes(label));
    }
  });
}
