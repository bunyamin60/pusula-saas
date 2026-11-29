import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function load(file, dependencies) {
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, Response, URL, crypto,
    require(name) {
      if (!(name in dependencies)) throw Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

const guest = "11111111-1111-4111-8111-111111111111";
const uuid = "22222222-2222-4222-8222-222222222222";
const contract = load("lib/venueModules.ts", {});
const modules = load("lib/venueModulesServer.ts", { "server-only": {}, "@/lib/venueModules": contract });
class MockResponse extends Response {
  cookies = { set() {} };
  static json(body, options) {
    return new MockResponse(JSON.stringify(body), {
      ...options, headers: { ...options?.headers, "Content-Type": "application/json" },
    });
  }
}

function fixture(options = {}) {
  const calls = [];
  const client = {
    async rpc(name, args) {
      calls.push({ name, args });
      if (name === "get_guest_module_context") {
        assert.equal(args.p_guest_id, guest);
        return options.contextError ? { error: { code: "PGRST202" } }
          : { data: options.noSession ? [] : [{ venue_id: uuid, venue_slug: "venue_a", session_id: uuid }], error: null };
      }
      if (options.rpcError) return { error: new Error("existing-rpc-verification-denied") };
      if (options.atomicMissing) return { error: { code: "PGRST202", message: "function-not-found" } };
      if (options.accrualError) return { error: { code: "P0001", message: options.accrualError } };
      if (["touch_guest_play_session", "award_guest_xp", "submit_quiz_answer", "submit_game_result"].includes(name)) {
        assert.equal(args.p_expected_session_id, uuid);
      }
      const data = name === "start_quiz_attempt" ? {
        ok: true, attempt_id: uuid, expires_at: "2030-01-01T00:00:00Z", category: "turkey",
        question_ids: ["q1"], current_index: 0,
      } : name === "start_quiz_question" ? {
        ok: true, question_deadline_at: "2030-01-01T00:00:00Z",
      } : name === "submit_quiz_answer" ? {
        ok: true, completed: false, raw_score: 100,
      } : name.includes("leaderboard") || name === "touch_guest_table_session" ? [] : {
        ok: true, accrual_allowed: true, elapsed_seconds: 10, credited_seconds: 10, granted: 5,
      };
      return { data, error: null };
    },
    from(table) {
      let value;
      const chain = {
        select() { return chain; },
        eq(key, id) {
          if (table === "venue_module_settings") { assert.equal(key, "venue_id"); assert.equal(id, uuid); }
          value = id; return chain;
        },
        async maybeSingle() {
          return options.schemaMissing ? { data: null, error: { code: "PGRST205" } }
            : { data: options.rowMissing ? null : { venue_id: value,
              package: options.package ?? "games", loyalty_enabled: options.loyalty ?? false }, error: null };
        },
        delete() { calls.push({ name: `delete:${table}` }); return chain; },
        then(resolve) { resolve({ error: null }); },
      };
      return chain;
    },
  };
  const gate = load("lib/guestGameAccessServer.ts", {
    "server-only": {}, "next/server": { NextResponse: MockResponse },
    "@/lib/supabaseAdmin": { getSupabaseAdmin: () => client },
    "@/lib/venueModulesServer": modules,
  });
  const common = { "server-only": {}, "@/lib/supabaseAdmin": { getSupabaseAdmin: () => client },
    "@/lib/guestGameAccessServer": gate };
  const economy = load("lib/economyV2Server.ts", common);
  const sessions = load("lib/guestSessionServer.ts", { ...common, "@/lib/venueModulesServer": modules });
  const board = load("lib/leaderboardServer.ts", common);
  const quiz = load("lib/quizServer.ts", {
    ...common, "@/lib/leaderboardServer": board,
    "@/lib/quizBank": { isQuizCategoryId: () => true },
    "@/lib/quizBank.server": { getServerQuizCategory: () => ({ questions: [{ id: "q1", answer: 0, prompt: "test", options: ["a", "b"] }] }) },
  });
  const routeDependencies = {
    "next/server": { NextResponse: MockResponse },
    "@/lib/deviceCookie": { resolveDevice: async () => ({ id: guest, token: "test-only", fresh: false }), applyDeviceCookie: (r) => r },
    "@/lib/guestGameAccessServer": gate,
    "@/lib/guestSessionServer": sessions,
    "@/lib/economyV2Server": economy,
    "@/lib/leaderboardServer": board,
    "@/lib/quizServer": quiz,
    "@/lib/guestAvatars": { isGuestAvatarUrl: () => false },
    "@/lib/quizBank": { isQuizCategoryId: () => true },
    "@/lib/tenant": { sanitizeTenantId: (id) => id || null },
    "@/lib/economyServer": { economyClient: () => client },
  };
  const actions = {
    heartbeat: () => economy.touchGuestPlaySession({ guestId: guest, playing: true }),
    xp: () => economy.awardGuestXp({ guestId: guest, activityName: "quiz", score: 200 }),
    reset: () => economy.resetGuestPlaySessions(guest),
    startGame: () => sessions.touchGuestTable({ guestId: guest, venueSlug: "venue_a", action: "start", gameType: "blockblast" }),
    startQuiz: () => quiz.startQuizAttempt({ guestId: guest, category: "turkey", nickname: "test", avatarUrl: null }),
    quizQuestion: () => quiz.startQuizQuestion({ guestId: guest, attemptId: uuid, questionId: "q1" }),
    quizAnswer: () => quiz.submitQuizAnswer({ guestId: guest, attemptId: uuid, questionId: "q1", answerIndex: 0 }),
    score: () => board.submitGameResult({ guestId: guest, gameKey: "blockblast", rawScore: 200, category: "", nickname: "test", avatarUrl: null, submissionId: uuid }),
    leaderboard: () => board.getGameLeaderboard({ guestId: guest, gameKey: "blockblast" }),
    weekly: () => board.getWeeklyLeaderboard(guest),
  };
  return { calls, gate, sessions, actions, route: (path) => load(path, routeDependencies) };
}

for (const [name, options, code] of [
  ["loyalty package", { package: "loyalty" }, 403],
  ["missing schema", { schemaMissing: true }, 503],
  ["missing config", { rowMissing: true }, 503],
  ["missing context RPC", { contextError: true }, 503],
  ["stale/no active session", { noSession: true }, 403],
  ["invalid package", { package: "forged" }, 503],
]) {
  for (const action of Object.keys(fixture().actions)) {
    test(`${name}: ${action} is denied before any game RPC/write`, async () => {
      const f = fixture(options);
      await assert.rejects(f.actions[action](), (e) => e.status === code);
      assert.equal(f.calls.filter((call) => call.name !== "get_guest_module_context").length, 0);
    });
  }
}

for (const loyalty of [false, true]) {
  for (const action of Object.keys(fixture().actions)) {
    test(`games package, loyalty=${loyalty}: ${action} reaches existing implementation`, async () => {
      const f = fixture({ loyalty });
      await f.actions[action]();
      assert.ok(f.calls.some((call) => call.name !== "get_guest_module_context"));
    });
  }
}

test("requested tenant cannot redirect game start to another venue", async () => {
  const f = fixture();
  await assert.rejects(f.sessions.touchGuestTable({ guestId: guest, venueSlug: "venue_b", action: "start", gameType: "quiz" }),
    (e) => e.status === 403 && e.reason === "venue-mismatch");
  assert.equal(f.calls.filter((call) => call.name === "touch_guest_table_session").length, 0);
});

test("plain session touch/end and QR joins are not blocked by games entitlement", async () => {
  const f = fixture({ package: "loyalty" });
  await f.sessions.touchGuestTable({ guestId: guest, venueSlug: "venue_a", action: "touch" });
  await f.sessions.touchGuestTable({ guestId: guest, venueSlug: "venue_a", action: "end" });
  await f.sessions.joinGuestTable({ guestId: guest, venueSlug: "venue_a", publicToken: uuid });
  assert.equal(f.calls.filter((call) => call.name === "get_guest_module_context").length, 0);
});

test("module approval does not suppress an existing RPC verification failure", async () => {
  const f = fixture({ rpcError: true });
  await assert.rejects(f.actions.xp(), /existing-rpc-verification-denied/);
});

const routes = [
  ["app/api/guest/session/route.ts", "POST", { tenantId: "venue_a", action: "start", gameType: "quiz" }],
  ["app/api/economy/tables/join/route.ts", "POST", { tenantId: "venue_a", action: "start", gameType: "quiz" }],
  ["app/api/economy/play/heartbeat/route.ts", "POST", { playing: true }],
  ["app/api/economy/play/reset/route.ts", "POST", {}],
  ["app/api/economy/xp/route.ts", "POST", { activityName: "quiz", score: 200 }],
  ["app/api/quiz/attempt/route.ts", "POST", { category: "turkey" }],
  ["app/api/quiz/attempt/route.ts", "PUT", { attemptId: uuid, questionId: "q1" }],
  ["app/api/quiz/attempt/route.ts", "PATCH", { attemptId: uuid, questionId: "q1", answerIndex: 0 }],
  ["app/api/leaderboard/route.ts", "GET", null],
  ["app/api/leaderboard/route.ts", "POST", { gameKey: "blockblast", rawScore: 200 }],
  ["app/api/economy/status/route.ts", "GET", null],
  ["app/api/economy/status/route.ts", "POST", { tenantId: "venue_b" }],
];
for (const [file, method, body] of routes) {
  for (const [options, code] of [[{ package: "loyalty" }, 403], [{ schemaMissing: true }, 503]]) {
    test(`${file} ${method}: HTTP ${code}, forged client claims cannot grant games`, async () => {
      const f = fixture(options);
      const request = new Request("http://localhost/api/test?tenantId=venue_b&package=games", {
        method,
        ...(body === null ? {} : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, guestId: "other", venueId: "other", package: "games", venueVerified: true, elapsed_seconds: 999999 }),
        }),
      });
      const response = await f.route(file)[method](request);
      assert.equal(response.status, code);
      assert.equal((await response.json()).ok, false);
      assert.equal(f.calls.filter((call) => call.name !== "get_guest_module_context").length, 0);
    });
  }
}

test("legacy status reads only the server-resolved venue and never awards a stamp", async () => {
  const f = fixture();
  await f.route("app/api/economy/status/route.ts").POST(new Request("http://localhost/api/economy/status?tenantId=venue_b", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tenantId: "venue_b" }),
  }));
  for (const call of f.calls.filter((c) => c.name !== "get_guest_module_context")) {
    assert.equal(call.args.p_tenant_id, "venue_a");
    assert.notEqual(call.name, "settle_weekly_leader_stamp");
  }
});

for (const reason of ["guest-session-changed", "module-disabled", "venue_verification_required"]) {
  for (const action of ["heartbeat", "xp", "quizAnswer", "score"]) {
    test(`DB atomic rejection survives successful preflight: ${action} / ${reason}`, async () => {
      const f = fixture({ accrualError: reason });
      await assert.rejects(f.actions[action](), (e) => e.reason === reason && e.status === (reason === "guest-session-changed" ? 409 : 403));
    });
  }
}

for (const action of ["heartbeat", "xp", "quizAnswer", "score"]) {
  test(`missing atomic RPC fails closed after successful preflight: ${action}`, async () => {
    const f = fixture({ atomicMissing: true });
    await assert.rejects(f.actions[action](), (e) => e.status === 503 && e.reason === "atomic-accrual-unavailable");
  });
}
