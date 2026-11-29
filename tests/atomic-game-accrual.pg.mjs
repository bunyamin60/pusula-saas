// Real PostgreSQL regression suite in a disposable local cluster only.
// Never reads .env, Supabase credentials or an existing database connection.
// Run: node tests/atomic-game-accrual.pg.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const bin = process.env.TEST_POSTGRES_BIN ?? "C:/Program Files/PostgreSQL/17/bin";
const executable = (name) => path.join(bin, `${name}${process.platform === "win32" ? ".exe" : ""}`);
for (const name of ["initdb", "pg_ctl", "psql"]) {
  if (!fs.existsSync(executable(name))) throw Error(`Local PostgreSQL binary unavailable: ${name}`);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-atomic-pg-"));
const dataDir = path.join(root, "data");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PG")));
const server = net.createServer();
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const args = ["-X", "-q", "-A", "-t", "-h", "127.0.0.1", "-p", String(port), "-U", "codex_test", "-d", "postgres", "-v", "ON_ERROR_STOP=1"];
const sessions = new Set();
let running = false;
let passed = 0;
function binary(name, args, input) {
  // A daemon may inherit pg_ctl's captured Windows pipes after pg_ctl exits.
  // Ignore those handles; PostgreSQL itself logs to the explicit local file.
  const result = spawnSync(executable(name), args, { env, input, encoding: "utf8", windowsHide: true, timeout: 30000,
    ...(name === "pg_ctl" ? { stdio: "ignore" } : {}),
  });
  if (result.error || result.status !== 0) throw Error(`${name}: ${result.error?.message ?? result.stderr}`);
  return result.stdout?.trim() ?? "";
}
function sql(text) { return binary("psql", args, text); }
function json(text) { return JSON.parse(sql(text)); }
function rejects(text, reason) {
  assert.throws(() => sql(text), (error) => error.message.includes(reason));
}
async function check(name, action) {
  await action(); passed += 1; console.log(`PASS ${name}`);
}

class Session {
  constructor() {
    this.process = spawn(executable("psql"), args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.errors = "";
    this.process.stdout.setEncoding("utf8");
    this.process.stderr.setEncoding("utf8");
    this.process.stdout.on("data", (text) => {
      if (!this.pending) return;
      this.pending.buffer += text;
      const index = this.pending.buffer.indexOf(this.pending.marker);
      if (index >= 0) {
        const pending = this.pending; this.pending = null;
        clearTimeout(pending.timer); pending.resolve(pending.buffer.slice(0, index).trim());
      }
    });
    this.process.stderr.on("data", (text) => { this.errors += text; });
    this.process.on("error", (e) => this.fail(e));
    this.process.on("exit", () => this.fail(Error(this.errors || "psql session ended")));
    sessions.add(this);
  }
  fail(error) {
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.reject(error); this.pending = null; }
  }
  exec(text) {
    assert.ok(!this.pending, "Only one command may be pending per connection");
    const marker = `END_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.fail(Error("session timeout")); this.process.kill(); }, 15000);
      this.pending = { marker, resolve, reject, timer, buffer: "" };
      this.process.stdin.write(`${text}\n\\echo ${marker}\n`);
    });
  }
  close() { this.process.stdin.end("ROLLBACK;\n\\q\n"); sessions.delete(this); }
}

async function blocked(pid) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (sql(`select cardinality(pg_blocking_pids(${Number(pid)})) > 0;`) === "t") return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw Error("Expected concurrent transaction did not block on a database lock");
}

let a, b, tableA, tokenA, tokenB;
function join(guest, venue, token) {
  return `select row_to_json(j) from public.join_guest_table('${guest}', '${venue}', '${token}', 40, 29, 1) j;`;
}
function guest() {
  const id = randomUUID();
  const result = json(join(id, "regression_a", tokenA));
  assert.equal(result.venue_verified, true);
  return { id, session: result.session_id };
}
const heartbeat = (g) => `select public.touch_guest_play_session('${g.id}',true,'${g.session}');`;
const xp = (g, activity = "regression") => `select public.award_guest_xp('${g.id}','${activity}',200,'${g.session}');`;
function count(g, venue = b) {
  return Number(sql(`select (select count(*) from public.guest_xp_events where guest_id='${g.id}' and venue_id='${venue}') + (select count(*) from public.guest_play_sessions where guest_id='${g.id}' and venue_id='${venue}');`));
}

try {
  console.log("Local PostgreSQL: initializing disposable cluster");
  binary("initdb", ["-D", dataDir, "-A", "trust", "-U", "codex_test", "--no-locale", "-E", "UTF8"]);
  console.log("Local PostgreSQL: starting loopback-only server");
  running = true;
  binary("pg_ctl", ["-D", dataDir, "-l", path.join(root, "postgres.log"), "-o", `-h 127.0.0.1 -p ${port} -F`, "-w", "start"]);
  sql(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, phone text, phone_confirmed_at timestamptz);
    create table auth.identities (user_id uuid references auth.users(id), provider text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema public,auth to anon,authenticated,service_role; grant execute on function auth.uid() to public;`);
  const migrationDir = new URL("../supabase/migrations/", import.meta.url);
  const files = fs.readdirSync(migrationDir).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    sql(fs.readFileSync(new URL(file, migrationDir), "utf8"));
    if (file.startsWith("20261003141149")) sql("insert into public.venues(name,slug) values ('Local bootstrap','arada_cadde54');");
    if (file.startsWith("20261004120000")) sql("update public.venues set latitude=40,longitude=29,verification_radius_m=150,verification_max_accuracy_m=100,verification_ttl_minutes=30;");
  }
  console.log(`PASS all ${files.length} V2 migrations applied to disposable local PostgreSQL`);
  a = sql("insert into public.venues(name,slug,latitude,longitude) values ('Fixture A','regression_a',40,29) returning id;");
  b = sql("insert into public.venues(name,slug,latitude,longitude) values ('Fixture B','regression_b',40,29) returning id;");
  tableA = json(`insert into public.venue_tables(venue_id,name) values ('${a}','Local A') returning row_to_json(venue_tables);`);
  tokenA = tableA.public_token;
  tokenB = sql(`insert into public.venue_tables(venue_id,name) values ('${b}','Local B') returning public_token;`);
  sql(`insert into public.venue_xp_configs(venue_id,activity_name,base_xp,max_xp_per_action,cooldown_seconds)
    values ('${a}','regression',30,30,60),('${b}','regression',30,30,60),('${a}','cap_test',30,30,0);`);

  await check("games entitlement with loyalty disabled preserves XP, cooldown and daily cap", () => {
    const g = guest();
    assert.equal(json(xp(g)).granted, 30);
    assert.equal(json(xp(g)).reason, "cooldown");
    sql(`update public.guest_xp_accounts set xp_total=99,xp_day_earned=99 where player_account_id='${g.id}' and venue_id='${a}';`);
    assert.equal(json(xp(g, "cap_test")).granted, 1);
    assert.equal(json(xp(g, "cap_test")).reason, "daily_cap");
  });
  await check("heartbeat credits server delta to the same authorized venue", () => {
    const g = guest();
    json(heartbeat(g));
    sql(`update public.guest_play_sessions set last_heartbeat_at=now()-interval '10 seconds' where guest_id='${g.id}';`);
    const beat = json(heartbeat(g));
    assert.ok(beat.credited_seconds >= 10 && beat.credited_seconds <= 11);
    assert.equal(beat.elapsed_seconds, beat.credited_seconds);
    assert.equal(count(g), 0);
  });
  await check("loyalty-only, missing module, stale, inactive and unverified contexts deny writes", () => {
    for (const [setup, reason] of [
      [`update public.venue_module_settings set package='loyalty' where venue_id='${a}'`, "module-disabled"],
      [`delete from public.venue_module_settings where venue_id='${a}'`, "module-settings-unavailable"],
      ["SESSION_STALE", "active_session_required"], ["UNVERIFIED", "venue_verification_required"],
      [`update public.venue_tables set is_active=false where id='${tableA.id}'`, "active_session_required"],
    ]) {
      const g = guest();
      sql(setup === "SESSION_STALE" ? `update public.guest_table_sessions set last_seen_at=now()-interval '3 minutes' where guest_id='${g.id}'`
        : setup === "UNVERIFIED" ? `delete from public.guest_venue_verifications where guest_id='${g.id}'` : setup);
      rejects(heartbeat(g), reason); rejects(xp(g), reason);
      assert.equal(count(g, a), 0);
      sql(`insert into public.venue_module_settings(venue_id) values ('${a}') on conflict(venue_id) do update set package='games'; update public.venue_tables set is_active=true where id='${tableA.id}';`);
    }
  });

  for (const earn of [heartbeat, xp]) {
    await check(`${earn === xp ? "XP" : "heartbeat"}: earning holds lock against concurrent QR move`, async () => {
      const g = guest(); const one = new Session(); const two = new Session();
      await one.exec(`begin; ${earn(g)}`);
      const pid = await two.exec("select pg_backend_pid();");
      const moving = two.exec(join(g.id, "regression_b", tokenB));
      await blocked(pid);
      await one.exec("commit;"); await moving;
      rejects(earn(g), "guest-session-changed"); assert.equal(count(g), 0);
      one.close(); two.close();
    });
    await check(`${earn === xp ? "XP" : "heartbeat"}: QR move wins race and old session is rejected`, async () => {
      const g = guest(); const one = new Session(); const two = new Session();
      await one.exec(`begin; ${join(g.id, "regression_b", tokenB)}`);
      const pid = await two.exec("select pg_backend_pid();");
      const earning = two.exec(earn(g)).then(() => { throw Error("stale expected session unexpectedly earned"); }, (e) => { assert.match(e.message, /guest-session-changed/); });
      await blocked(pid); await one.exec("commit;"); await earning;
      assert.equal(count(g), 0); one.close(); two.close();
    });
  }

  await check("earning locks package row against downgrade until commit", async () => {
    const g = guest(); const one = new Session(); const two = new Session();
    await one.exec(`begin; ${xp(g)}`);
    const pid = await two.exec("select pg_backend_pid();");
    const downgrade = two.exec(`update public.venue_module_settings set package='loyalty' where venue_id='${a}';`);
    await blocked(pid); await one.exec("commit;"); await downgrade;
    rejects(heartbeat(g), "module-disabled"); one.close(); two.close();
    sql(`update public.venue_module_settings set package='games' where venue_id='${a}';`);
  });
  await check("downgrade wins race: waiting earning sees new package and writes nothing", async () => {
    const g = guest(); const one = new Session(); const two = new Session();
    await one.exec(`begin; update public.venue_module_settings set package='loyalty' where venue_id='${a}';`);
    const pid = await two.exec("select pg_backend_pid();");
    const earning = two.exec(xp(g)).then(() => { throw Error("downgraded venue earned XP"); }, (e) => { assert.match(e.message, /module-disabled/); });
    await blocked(pid); await one.exec("commit;"); await earning;
    assert.equal(count(g, a), 0); one.close(); two.close();
    sql(`update public.venue_module_settings set package='games' where venue_id='${a}';`);
  });
  await check("wall-clock verification is checked after a contended lock", async () => {
    const g = guest(); const one = new Session(); const two = new Session();
    await one.exec(`begin; select pg_advisory_xact_lock(hashtextextended('${g.id}',0));
      update public.guest_venue_verifications set expires_at=clock_timestamp()+interval '500 milliseconds' where guest_id='${g.id}';`);
    const pid = await two.exec("select pg_backend_pid();");
    const earning = two.exec(xp(g)).then(() => { throw Error("expired verification earned XP"); }, (e) => { assert.match(e.message, /venue_verification_required/); });
    await blocked(pid); await new Promise((resolve) => setTimeout(resolve, 700));
    await one.exec("commit;"); await earning; assert.equal(count(g, a), 0);
    one.close(); two.close();
  });
  await check("verification expiry during balance-row contention rejects the actual XP write", async () => {
    const g = guest(); const one = new Session(); const two = new Session();
    sql(`insert into public.guest_xp_accounts(guest_id,venue_id,player_account_id) values ('${g.id}','${a}','${g.id}');
      update public.guest_venue_verifications set expires_at=clock_timestamp()+interval '2 seconds' where guest_id='${g.id}';`);
    await one.exec(`begin; select id from public.guest_xp_accounts where player_account_id='${g.id}' for update;`);
    const pid = await two.exec("select pg_backend_pid();");
    const earning = two.exec(xp(g, "cap_test")).then(() => { throw Error("expired verification passed the actual write"); }, (e) => { assert.match(e.message, /venue_verification_required/); });
    await blocked(pid); await new Promise((resolve) => setTimeout(resolve, 2100));
    await one.exec("commit;"); await earning;
    assert.equal(sql(`select xp_total from public.guest_xp_accounts where player_account_id='${g.id}';`), "0");
    assert.equal(sql(`select count(*) from public.guest_xp_events where guest_id='${g.id}';`), "0");
    one.close(); two.close();
  });
  await check("a direct earning insert cannot target a different venue", () => {
    const g = guest();
    rejects(`insert into public.guest_xp_events(guest_id,venue_id,guest_table_session_id,activity_name,computed_xp,granted_xp,player_account_id)
      values ('${g.id}','${b}','${g.session}','regression',30,30,'${g.id}');`, "guest-session-changed");
    assert.equal(count(g), 0);
  });
  await check("non-key table activation changes wait for the earning transaction", async () => {
    const g = guest(); const one = new Session(); const two = new Session();
    await one.exec(`begin; ${heartbeat(g)}`);
    const pid = await two.exec("select pg_backend_pid();");
    const disable = two.exec(`update public.venue_tables set is_active=false where id='${tableA.id}';`);
    await blocked(pid); await one.exec("commit;"); await disable;
    rejects(xp(g), "active_session_required"); one.close(); two.close();
    sql(`update public.venue_tables set is_active=true where id='${tableA.id}';`);
  });
  await check("a direct session update also blocks without relying on advisory cooperation", async () => {
    const g = guest(); const one = new Session(); const two = new Session();
    await one.exec(`begin; ${xp(g)}`);
    const pid = await two.exec("select pg_backend_pid();");
    const end = two.exec(`update public.guest_table_sessions set status='ended', ended_at=now() where id='${g.session}';`);
    await blocked(pid); await one.exec("commit;"); await end;
    rejects(heartbeat(g), "active_session_required"); one.close(); two.close();
  });
  await check("Quiz server scoring, duplicate protection and result venue are preserved", () => {
    const g = guest();
    const attempt = json(`select public.start_quiz_attempt('${g.id}','turkey',array['local_question'],array[0]::smallint[],'Local Test',null);`);
    json(`select public.start_quiz_question('${g.id}','${attempt.attempt_id}','local_question');`);
    const submit = `select public.submit_quiz_answer('${g.id}','${attempt.attempt_id}','local_question',0,'${g.session}');`;
    const result = json(submit); assert.equal(result.points_awarded, 100);
    assert.equal(json(submit).duplicate, true);
    assert.equal(sql(`select count(*) from public.game_results where guest_id='${g.id}' and venue_id='${a}';`), "1");
  });
  await check("Quiz and game results cannot mint reward contributions after package downgrade", () => {
    const g = guest();
    const attempt = json(`select public.start_quiz_attempt('${g.id}','turkey',array['local_question'],array[0]::smallint[],'Local Test',null);`);
    json(`select public.start_quiz_question('${g.id}','${attempt.attempt_id}','local_question');`);
    sql(`update public.venue_module_settings set package='loyalty' where venue_id='${a}';`);
    rejects(`select public.submit_quiz_answer('${g.id}','${attempt.attempt_id}','local_question',0,'${g.session}');`, "module-disabled");
    rejects(`select public.submit_game_result('${g.id}','blockblast',200,'','Local Test',null,'${randomUUID()}','${g.session}');`, "module-disabled");
    assert.equal(sql(`select count(*) from public.game_results where guest_id='${g.id}';`), "0");
    sql(`update public.venue_module_settings set package='games' where venue_id='${a}';`);
  });
  await check("real RLS and column privileges prohibit owner package upgrade and cross-tenant access", () => {
    const user = randomUUID();
    sql(`insert into auth.users(id) values ('${user}'); insert into public.venue_members(venue_id,user_id,role) values ('${a}','${user}','owner');`);
    rejects(`begin; set local role authenticated; set local request.jwt.claim.sub='${user}'; update public.venue_module_settings set package='games' where venue_id='${a}';`, "permission denied");
    assert.equal(sql(`begin; set local role authenticated; set local request.jwt.claim.sub='${user}'; select count(*) from public.venue_module_settings; rollback;`), "1");
    assert.equal(sql(`begin; set local role authenticated; set local request.jwt.claim.sub='${user}'; with changed as (update public.venue_module_settings set loyalty_enabled=true where venue_id='${b}' returning *) select count(*) from changed; rollback;`), "0");
    assert.equal(sql(`begin; set local role authenticated; set local request.jwt.claim.sub='${user}'; update public.venue_module_settings set loyalty_enabled=true where venue_id='${a}' returning loyalty_enabled; rollback;`), "t");
  });
  await check("private internals and lock helper cannot be called by service_role or browsers", () => {
    for (const signature of ["lock_guest_game_accrual_context(uuid,uuid)", "enforce_game_accrual_write_context()", "award_guest_xp_accrual_internal(uuid,text,integer)", "touch_guest_play_session_accrual_internal(uuid,boolean)", "submit_quiz_answer_accrual_internal(uuid,uuid,text,integer)", "submit_game_result_accrual_internal(uuid,text,integer,text,text,text,uuid)"]) {
      for (const role of ["anon", "authenticated", "service_role"]) {
        assert.equal(sql(`select has_function_privilege('${role}','public.${signature}','execute');`), "f");
      }
    }
    for (const role of ["anon", "authenticated"]) {
      assert.equal(sql(`select has_function_privilege('${role}','public.award_guest_xp(uuid,text,integer,uuid)','execute');`), "f");
    }
    assert.equal(sql("select has_function_privilege('service_role','public.award_guest_xp(uuid,text,integer,uuid)','execute');"), "t");
  });
  console.log(JSON.stringify({ suite: "real disposable local PostgreSQL", testsPassed: passed, remoteConnections: 0 }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (const session of sessions) session.close();
  if (running) {
    const status = spawnSync(executable("pg_ctl"), ["-D", dataDir, "status"], { env, windowsHide: true, stdio: "ignore", timeout: 10000 });
    if (status.status === 0) binary("pg_ctl", ["-D", dataDir, "-m", "immediate", "-w", "stop"]);
  }
  const resolved = path.resolve(root);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("arada-atomic-pg-")) {
    throw Error("Refusing unsafe temporary directory cleanup");
  }
  try {
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.error(`Temporary cluster cleanup failed: ${error.code}`);
    process.exitCode = 1;
  }
}
