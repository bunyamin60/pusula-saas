import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function loadTs(file, dependencies) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    Response,
    URL,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

function fixture({ signedIn = true, role = "owner", venue = "venue_a", dbError = false } = {}) {
  const writes = [];
  const reads = [];
  const supabase = {
    auth: {
      async getClaims() {
        return { data: signedIn ? { claims: { sub: "user_a" } } : null, error: null };
      },
    },
    from(table) {
      const filters = {};
      let payload;
      const query = {
        select() { return query; },
        eq(key, value) { filters[key] = value; return query; },
        update(value) { payload = value; return query; },
        upsert(value) { payload = value; return query; },
        async maybeSingle() {
          if (table === "venues") {
            reads.push(filters.slug);
            return {
              data: filters.slug === venue
                ? { id: "venue_uuid_a", slug: venue, name: "Test Venue", is_active: true }
                : null,
              error: null,
            };
          }
          if (table === "venue_members") {
            assert.equal(filters.venue_id, "venue_uuid_a");
            assert.equal(filters.user_id, "user_a");
            return { data: { role }, error: null };
          }
          assert.equal(table, "tenant_settings");
          writes.push({ id: filters.id ?? payload.id, payload });
          return dbError
            ? { data: null, error: { message: "write-unavailable" } }
            : { data: { id: filters.id ?? payload.id, ...payload }, error: null };
        },
      };
      return query;
    },
  };
  const merchant = loadTs("lib/merchantAuth.ts", {
    "@/lib/supabase/server": { createServerSupabaseClient: async () => supabase },
  });
  const route = loadTs("app/api/tenant-settings/route.ts", {
    "@/lib/merchantAuth": merchant,
    "@/lib/campaignState": {
      campaignToRow(settings) {
        // Include an injected id to prove the server-owned scope wins even
        // if a future serializer starts carrying client identity fields.
        return { id: settings.id, enabled_games: settings.enabledGames };
      },
    },
    "@/lib/supabase": {
      getSupabase() {
        if (!signedIn || role !== "owner") throw new Error("Unauthorized DB write attempted");
        return supabase;
      },
    },
    "@/lib/tenant": {
      resolveTenantId: (value) => value || "default_venue",
      sanitizeTenantId: (value) => value && /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/.test(value)
        ? value : null,
    },
  });
  function request(id = "venue_a", origin = "http://localhost:3012") {
    return new Request(`http://localhost:3012/api/tenant-settings${id === null ? "" : `?id=${encodeURIComponent(id)}`}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ id: "venue_b", venueId: "venue_b", enabledGames: { quiz: false } }),
    });
  }
  return { route, writes, reads, request };
}

test("anonymous cannot change game settings", async () => {
  const f = fixture({ signedIn: false });
  const response = await f.route.PUT(f.request());
  assert.equal(response.status, 401);
  assert.equal(f.writes.length, 0);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});

for (const role of ["manager", "staff"]) {
  test(`${role} cannot change game settings`, async () => {
    const f = fixture({ role });
    assert.equal((await f.route.PUT(f.request())).status, 403);
    assert.equal(f.writes.length, 0);
  });
}

test("owner cannot target another venue", async () => {
  const f = fixture();
  assert.equal((await f.route.PUT(f.request("venue_b"))).status, 403);
  assert.equal(f.writes.length, 0);
});

test("owner saves existing game flags only under authenticated venue scope", async () => {
  const f = fixture();
  const response = await f.route.PUT(f.request("VENUE_A"));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, "venue_a");
  assert.equal(body.enabled_games.quiz, false);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].id, "venue_a");
});

for (const id of [null, "../venue_b"]) {
  test(`missing/invalid venue never falls back to default: ${id}`, async () => {
    const f = fixture();
    assert.equal((await f.route.PUT(f.request(id))).status, 400);
    assert.equal(f.reads.length, 0);
    assert.equal(f.writes.length, 0);
  });
}

test("cross-origin writes are rejected before auth or persistence", async () => {
  const f = fixture();
  assert.equal((await f.route.PUT(f.request("venue_a", "https://other.example"))).status, 403);
  assert.equal(f.reads.length, 0);
  assert.equal(f.writes.length, 0);
});

test("persistence failures remain failures and are not cached", async () => {
  const f = fixture({ dbError: true });
  const response = await f.route.PUT(f.request());
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});
