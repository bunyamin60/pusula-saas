import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function load(file, dependencies = {}) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, Response, URL,
    require(name) {
      if (!(name in dependencies)) throw Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

const contract = load("lib/venueModules.ts");
const server = load("lib/venueModulesServer.ts", {
  "server-only": {}, "@/lib/venueModules": contract,
});

function fixture(options = {}) {
  let row = {
    venue_id: "venue_uuid_a", package: options.package ?? "games",
    loyalty_enabled: options.optIn ?? false,
  };
  const writes = [];
  const client = {
    auth: {
      async getClaims() {
        return { data: options.anonymous ? null : { claims: { sub: "user_a" } }, error: null };
      },
    },
    from(table) {
      const filters = {};
      let payload;
      const query = {
        select() { return query; },
        eq(key, value) { filters[key] = value; return query; },
        update(value) { payload = value; return query; },
        async maybeSingle() {
          if (table === "venues") {
            return {
              data: filters.slug === "venue_a" && !options.inactive
                ? { id: "venue_uuid_a", slug: "venue_a", name: "Test", is_active: true } : null,
              error: null,
            };
          }
          if (table === "venue_members") {
            return { data: { role: options.role ?? "owner" }, error: null };
          }
          assert.equal(table, "venue_module_settings");
          assert.equal(filters.venue_id, "venue_uuid_a");
          if (options.unavailable) return { data: null, error: { code: "PGRST205" } };
          if (options.missing) return { data: null, error: null };
          if (payload) {
            assert.equal(filters.package, "games");
            assert.equal(Object.keys(payload).join(","), "loyalty_enabled");
            if (options.packageChanged) return { data: null, error: null };
            writes.push(payload);
            row = { ...row, ...payload };
          }
          return { data: row, error: null };
        },
      };
      return query;
    },
  };
  const merchant = load("lib/merchantAuth.ts", {
    "@/lib/supabase/server": { createServerSupabaseClient: async () => client },
  });
  const route = load("app/api/merchant/modules/route.ts", {
    "@/lib/merchantAuth": merchant,
    "@/lib/supabase/server": { createServerSupabaseClient: async () => client },
    "@/lib/tenant": {
      sanitizeTenantId: (value) => value && /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/.test(value) ? value : null,
    },
    "@/lib/venueModules": contract,
    "@/lib/venueModulesServer": server,
  });
  function request(body, venue = "venue_a", origin = "http://localhost:3012") {
    return new Request(`http://localhost:3012/api/merchant/modules?venue=${encodeURIComponent(venue)}`, {
      method: body === undefined ? "GET" : "PATCH",
      headers: { Origin: origin, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  return { client, route, request, writes };
}

for (const [packageName, optedIn, games, loyalty] of [
  ["games", false, true, false], ["games", true, true, true],
  ["loyalty", false, false, true], ["loyalty", true, false, true],
]) {
  test(`${packageName}, opt-in=${optedIn}: games=${games}, loyalty=${loyalty}`, async () => {
    const f = fixture({ package: packageName, optIn: optedIn });
    const response = await f.route.GET(f.request());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const data = await response.json();
    assert.equal(data.modules.gamesEnabled, games);
    assert.equal(data.modules.loyaltyEnabled, loyalty);
  });
}

for (const enabled of [true, false]) {
  test(`games owner may set included loyalty=${enabled}`, async () => {
    const f = fixture({ optIn: !enabled });
    const response = await f.route.PATCH(f.request({ loyaltyEnabled: enabled }));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.modules.package, "games");
    assert.equal(data.modules.gamesEnabled, true);
    assert.equal(data.modules.loyaltyEnabled, enabled);
    assert.equal(f.writes.length, 1);
  });
}

for (const body of [
  { package: "games" }, { package: "games", loyaltyEnabled: true },
  { loyaltyEnabled: true, gamesEnabled: true },
  { loyaltyEnabled: true, venue_id: "venue_uuid_b" },
  { loyaltyEnabled: "true" }, {}, null,
]) {
  test(`owner cannot supply package/rights/identity or malformed preference: ${JSON.stringify(body)}`, async () => {
    const f = fixture({ package: "loyalty" });
    assert.equal((await f.route.PATCH(f.request(body))).status, 400);
    assert.equal(f.writes.length, 0);
  });
}

test("loyalty package cannot be disabled or upgraded through preference endpoint", async () => {
  const f = fixture({ package: "loyalty" });
  assert.equal((await f.route.PATCH(f.request({ loyaltyEnabled: false }))).status, 409);
  assert.equal(f.writes.length, 0);
});

for (const [options, status] of [
  [{ anonymous: true }, 401], [{ role: "manager" }, 403],
  [{ role: "staff" }, 403], [{ inactive: true }, 403],
]) {
  test(`GET/PATCH restrict access: ${JSON.stringify(options)}`, async () => {
    const f = fixture(options);
    assert.equal((await f.route.GET(f.request())).status, status);
    assert.equal((await f.route.PATCH(f.request({ loyaltyEnabled: true }))).status, status);
    assert.equal(f.writes.length, 0);
  });
}

test("owner cannot read or update another venue", async () => {
  const f = fixture();
  assert.equal((await f.route.GET(f.request(undefined, "venue_b"))).status, 403);
  assert.equal((await f.route.PATCH(f.request({ loyaltyEnabled: true }, "venue_b"))).status, 403);
  assert.equal(f.writes.length, 0);
});

test("cross-origin preference writes are denied", async () => {
  const f = fixture();
  assert.equal((await f.route.PATCH(f.request({ loyaltyEnabled: true }, "venue_a", "https://other.example"))).status, 403);
  assert.equal(f.writes.length, 0);
});

for (const options of [{ missing: true }, { unavailable: true }]) {
  test(`missing schema/config fails closed: ${JSON.stringify(options)}`, async () => {
    const f = fixture(options);
    assert.equal((await f.route.GET(f.request())).status, 503);
    await assert.rejects(server.requireVenueModule("venue_uuid_a", "games", f.client),
      (e) => e.status === 503);
    assert.equal(f.writes.length, 0);
  });
}

test("package change during preference write returns conflict without granting games", async () => {
  const f = fixture({ packageChanged: true });
  assert.equal((await f.route.PATCH(f.request({ loyaltyEnabled: true }))).status, 409);
  assert.equal(f.writes.length, 0);
});

test("server module guard denies games to loyalty-only and loyalty to opted-out games", async () => {
  await assert.rejects(server.requireVenueModule("venue_uuid_a", "games", fixture({ package: "loyalty" }).client),
    (e) => e.status === 403 && e.reason === "module-disabled");
  await assert.rejects(server.requireVenueModule("venue_uuid_a", "loyalty", fixture().client),
    (e) => e.status === 403);
  assert.equal((await server.requireVenueModule("venue_uuid_a", "games", fixture().client)).gamesEnabled, true);
});

test("migration gives authenticated only loyalty column writes and preserves legacy defaults", () => {
  const sql = fs.readFileSync(new URL("../supabase/migrations/20261124120000_v2_venue_module_entitlements.sql", import.meta.url), "utf8");
  assert.match(sql, /package text not null default 'games'/);
  assert.match(sql, /loyalty_enabled boolean not null default false/);
  assert.match(sql, /grant update \(loyalty_enabled\) on public\.venue_module_settings to authenticated/);
  assert.doesNotMatch(sql, /grant\s+(?:all|update)\s+on\s+(?:table\s+)?public\.venue_module_settings\s+to authenticated/i);
  assert.match(sql, /enable row level security/);
});
