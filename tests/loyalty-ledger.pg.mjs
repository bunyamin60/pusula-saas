// Real SQL tests on a new SCRAM-protected, loopback-only disposable cluster.
// Never loads .env, a Supabase backup, or a remote connection. Fixture data only.
// Run: node tests/loyalty-ledger.pg.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const bin = "C:/Program Files/PostgreSQL/17/bin";
const executable = (name) => path.join(bin, `${name}.exe`);
for (const name of ["initdb", "pg_ctl", "psql"]) assert.ok(fs.existsSync(executable(name)), `Missing ${name}`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-loyalty-pg-"));
const dataDir = path.join(root, "data");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  !/^(PG|SUPABASE|DATABASE_URL|ECONOMY|PLAYER_|GUEST_COOKIE)/i.test(k)));
const password = randomBytes(32).toString("base64url");
Object.assign(env, { PGHOST: "127.0.0.1", PGDATABASE: "postgres", PGUSER: "loyalty_test",
  PGPASSWORD: password, PGSSLMODE: "disable", PGCONNECT_TIMEOUT: "10" });
const listener = net.createServer();
await new Promise((ok, bad) => { listener.once("error", bad); listener.listen(0, "127.0.0.1", ok); });
env.PGPORT = String(listener.address().port);
await new Promise((ok) => listener.close(ok));
const args = ["-X", "-q", "-A", "-t", "--no-password", "-v", "ON_ERROR_STOP=1"];
let running = false;
let passed = 0;
const sessions = new Set();
function binary(name, arguments_, input) {
  const result = spawnSync(executable(name), arguments_, { env, input, encoding: "utf8", windowsHide: true,
    timeout: 30000, ...(name === "pg_ctl" ? { stdio: "ignore" } : {}) });
  if (result.error || result.status !== 0) throw Error(`${name}: ${result.error?.message ?? result.stderr ?? "failed"}`);
  return result.stdout?.trim() ?? "";
}
const sql = (text) => binary("psql", args, text);
const json = (text) => JSON.parse(sql(text));
const quote = (s) => `'${s.replaceAll("'", "''")}'`;
const asUser = (user, text) => `begin; set local role authenticated; set local request.jwt.claim.sub='${user}'; ${text} commit;`;
function rejects(text, reason) { assert.throws(() => sql(text), (e) => e.message.includes(reason)); }
async function check(name, fn) { await fn(); passed += 1; console.log(`PASS ${name}`); }

class Session {
  constructor() {
    this.process = spawn(executable("psql"), args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.errors = "";
    this.process.stdout.setEncoding("utf8"); this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (text) => { this.errors += text; });
    this.process.stdout.on("data", (text) => {
      if (!this.pending) return;
      this.pending.buffer += text;
      const index = this.pending.buffer.indexOf(this.pending.marker);
      if (index < 0) return;
      const task = this.pending; this.pending = null; clearTimeout(task.timer);
      task.resolve(task.buffer.slice(0, index).trim());
    });
    this.process.on("error", (e) => this.fail(e));
    this.process.on("exit", () => this.fail(Error(this.errors || "Local session ended")));
    sessions.add(this);
  }
  fail(error) {
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.reject(error); this.pending = null; }
  }
  exec(text) {
    assert.ok(!this.pending);
    const marker = `END_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.fail(Error("Local session timeout")); this.process.kill(); }, 15000);
      this.pending = { marker, resolve, reject, buffer: "", timer };
      this.process.stdin.write(`${text}\n\\echo ${marker}\n`);
    });
  }
  close() { if (!this.process.stdin.destroyed) this.process.stdin.end("rollback;\n\\q\n"); sessions.delete(this); }
}
async function blocked(pid) {
  for (let n = 0; n < 50; n++) {
    if (sql(`select cardinality(pg_blocking_pids(${Number(pid)})) > 0;`) === "t") return;
    await new Promise((ok) => setTimeout(ok, 40));
  }
  throw Error("Expected row-lock contention was not observed");
}

const owner = randomUUID(), owner2 = randomUUID(), ownerB = randomUUID(), customer = randomUUID();
let a, b, member, member2, memberB, historicalReceipt;
function player() {
  const id = randomUUID();
  sql(`insert into public.guest_sessions(id) values ('${id}');`);
  return id; // Existing guest trigger attaches the stable anonymous player.
}
const purchase = (p, key = randomUUID(), ref = randomUUID(), m = member, quantity = 1) =>
  `select public.award_loyalty_purchase_stamp('${m}','${p}','${key}',${quote(ref)},${quantity});`;
const award = (p, key, ref, m = member, u = owner, quantity = 1) => json(asUser(u, purchase(p, key, ref, m, quantity)));
const balance = (p, v = a) => Number(sql(`select coalesce((select stamp_balance from public.loyalty_accounts where venue_id='${v}' and player_account_id='${p}'),0);`));
const events = (p) => Number(sql(`select count(*) from public.loyalty_stamp_events where player_account_id='${p}';`));
const beginOwner = (u = owner) => `begin; set local role authenticated; set local request.jwt.claim.sub='${u}';`;

try {
  const passfile = path.join(root, "init-password.txt");
  fs.writeFileSync(passfile, password);
  binary("initdb", ["-D", dataDir, "-A", "scram-sha-256", "-U", "loyalty_test", `--pwfile=${passfile}`, "--no-locale", "-E", "UTF8"]);
  fs.unlinkSync(passfile); running = true;
  binary("pg_ctl", ["-D", dataDir, "-l", path.join(root, "postgres.log"), "-o",
    `-h 127.0.0.1 -p ${env.PGPORT} -F -c log_statement=none -c log_min_error_statement=panic`, "-w", "start"]);
  sql(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz, phone text, phone_confirmed_at timestamptz);
    create table auth.identities(user_id uuid references auth.users(id), provider text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema public,auth to anon,authenticated,service_role;
    grant execute on function auth.uid() to public;`);
  const dir = new URL("../supabase/migrations/", import.meta.url);
  // Keep the original account-ID contract tests before the code-only follow-up;
  // apply that follow-up below and verify that the old public path is closed.
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql") && f < "20261124180000").sort();
  for (const file of files) {
    sql(fs.readFileSync(new URL(file, dir), "utf8"));
    if (file.startsWith("20261003141149")) sql("insert into public.venues(name,slug) values ('Local fixture','arada_cadde54');");
    if (file.startsWith("20261124160000")) {
      // Prove the follow-up can upgrade an immutable historical purchase.
      const oldOwner = randomUUID(), oldPlayer = player();
      const oldVenue = sql("insert into public.venues(name,slug) values ('Old campaign fixture','loyalty_old') returning id;");
      sql(`insert into auth.users(id) values ('${oldOwner}');
        update public.venue_module_settings set package='loyalty' where venue_id='${oldVenue}';
        insert into public.venue_loyalty_settings values ('${oldVenue}',6,'Historical coffee');`);
      const oldMember = sql(`insert into public.venue_members(venue_id,user_id,role) values ('${oldVenue}','${oldOwner}','owner') returning id;`);
      historicalReceipt = json(asUser(oldOwner, `select public.award_loyalty_purchase_stamp('${oldMember}','${oldPlayer}','${randomUUID()}','historical-purchase');`));
    }
  }
  console.log(`PASS ${files.length} V2 migration files compile on disposable local PostgreSQL only`);
  a = sql("insert into public.venues(name,slug) values ('Local A','loyalty_a') returning id;");
  b = sql("insert into public.venues(name,slug) values ('Local B','loyalty_b') returning id;");
  sql(`insert into auth.users(id) values ('${owner}'),('${owner2}'),('${ownerB}'),('${customer}');
    update public.venue_module_settings set package='loyalty' where venue_id='${a}';
    update public.venue_module_settings set package='games',loyalty_enabled=true where venue_id='${b}';
    insert into public.venue_loyalty_settings(venue_id,stamp_goal,reward_description)
      values ('${a}',3,'Local coffee'),('${b}',2,'Local dessert');`);
  member = sql(`insert into public.venue_members(venue_id,user_id,role) values ('${a}','${owner}','owner') returning id;`);
  member2 = sql(`insert into public.venue_members(venue_id,user_id,role) values ('${a}','${owner2}','owner') returning id;`);
  memberB = sql(`insert into public.venue_members(venue_id,user_id,role) values ('${b}','${ownerB}','owner') returning id;`);

  await check("follow-up preserves immutable historical one-stamp purchases and removes old overload", () => {
    const row = json(`select row_to_json(e) from public.loyalty_stamp_events e where id='${historicalReceipt.event_id}';`);
    assert.equal(row.stamp_delta, 1); assert.equal(row.campaign_model, "PER_PURCHASE");
    assert.equal(row.eligible_item_count, 1); assert.equal(row.quantity_source, "owner_declared");
    assert.equal(sql("select to_regprocedure('public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text)') is null;"), "t");
  });
  for (const model of ["PER_ITEM", "PER_PURCHASE"]) {
    await check(`${model}: owner-declared 3 eligible products yields ${model === "PER_ITEM" ? 3 : 1} stamps`, () => {
      sql(`update public.venue_loyalty_settings set campaign_model='${model}' where venue_id='${a}';`);
      const p = player(), result = award(p, undefined, undefined, member, owner, 3);
      const delta = model === "PER_ITEM" ? 3 : 1;
      assert.equal(result.stamps_awarded, delta); assert.equal(balance(p), delta);
      assert.equal(result.campaign_model, model); assert.equal(result.eligible_item_count, 3);
      assert.equal(result.quantity_source, "owner_declared");
      const row = json(`select row_to_json(e) from public.loyalty_stamp_events e where id='${result.event_id}';`);
      assert.equal(row.stamp_delta, delta); assert.equal(row.eligible_item_count, 3);
    });
  }
  await check("quantity cap is enforced by DB for both campaign models, independent of API", () => {
    for (const model of ["PER_ITEM", "PER_PURCHASE"]) {
      sql(`update public.venue_loyalty_settings set campaign_model='${model}' where venue_id='${a}';`);
      const p = player();
      for (const qty of [0, -1, 21, 2147483647, null]) {
        rejects(asUser(owner, purchase(p, randomUUID(), randomUUID(), member, qty)), "loyalty-invalid-quantity");
      }
      assert.equal(balance(p), 0); assert.equal(events(p), 0);
      assert.equal(award(p, undefined, undefined, member, owner, 20).stamps_awarded, model === "PER_ITEM" ? 20 : 1);
    }
  });
  await check("quantity is part of idempotency; changing campaign cannot reinterpret a prior receipt", () => {
    sql(`update public.venue_loyalty_settings set campaign_model='PER_ITEM' where venue_id='${a}';`);
    const p = player(), key = randomUUID(), ref = randomUUID(); const first = award(p, key, ref, member, owner, 3);
    assert.equal(award(p, key, ref, member, owner, 3).duplicate, true);
    rejects(asUser(owner, purchase(p, key, ref, member, 4)), "loyalty-idempotency-conflict");
    rejects(asUser(owner, purchase(p, randomUUID(), ref, member, 4)), "loyalty-purchase-conflict");
    sql(`update public.venue_loyalty_settings set campaign_model='PER_PURCHASE' where venue_id='${a}';`);
    const replay = award(p, randomUUID(), ref, member, owner, 3);
    assert.equal(replay.event_id, first.event_id); assert.equal(replay.stamps_awarded, 3);
    assert.equal(replay.campaign_model, "PER_ITEM"); assert.equal(balance(p), 3); assert.equal(events(p), 1);
  });
  await check("owner can select their own model through existing RLS, without changing another venue", () => {
    assert.equal(sql(asUser(owner, `update public.venue_loyalty_settings set campaign_model='PER_ITEM' where venue_id='${a}' returning campaign_model;`)), "PER_ITEM");
    assert.equal(sql(asUser(owner, `with changed as (update public.venue_loyalty_settings set campaign_model='PER_ITEM' where venue_id='${b}' returning *) select count(*) from changed;`)), "0");
    rejects(asUser(owner, `update public.venue_loyalty_settings set campaign_model='CLIENT_DEFINED' where venue_id='${a}';`), "check constraint");
    sql(`update public.venue_loyalty_settings set campaign_model='PER_PURCHASE' where venue_id='${a}';`);
  });

  await check("owner award writes exactly one stamp and complete immutable audit", () => {
    const p = player(), key = randomUUID();
    const result = award(p, key, " receipt-1 ");
    assert.equal(result.duplicate, false); assert.equal(balance(p), 1); assert.equal(events(p), 1);
    const row = json(`select row_to_json(e) from public.loyalty_stamp_events e where id='${result.event_id}';`);
    assert.equal(row.venue_id, a); assert.equal(row.player_account_id, p);
    assert.equal(row.actor_user_id, owner); assert.equal(row.actor_member_id, member); assert.equal(row.actor_role, "owner");
    assert.equal(row.transaction_reference, "receipt-1"); assert.equal(row.idempotency_key, key);
    assert.equal(row.stamp_delta, 1); assert.equal(row.balance_before, 0); assert.equal(row.balance_after, 1);
    assert.equal(row.stamp_goal, 3); assert.equal(row.reward_description, "Local coffee"); assert.ok(Date.parse(row.created_at));
  });
  await check("same key and same purchase under a new key cannot award twice", () => {
    const p = player(), key = randomUUID(), ref = randomUUID();
    const first = award(p, key, ref);
    assert.equal(award(p, key, ref).event_id, first.event_id);
    assert.equal(award(p, randomUUID(), ref).duplicate, true);
    assert.equal(balance(p), 1); assert.equal(events(p), 1);
  });
  await check("key reuse with different purchase/customer and receipt reuse for another customer fail", () => {
    const p = player(), other = player(), key = randomUUID(), ref = randomUUID(); award(p, key, ref);
    rejects(asUser(owner, purchase(p, key, "different")), "loyalty-idempotency-conflict");
    rejects(asUser(owner, purchase(other, key, ref)), "loyalty-idempotency-conflict");
    rejects(asUser(owner, purchase(other, randomUUID(), ref)), "loyalty-purchase-conflict");
    assert.equal(balance(p), 1); assert.equal(balance(other), 0);
  });
  await check("owner of another venue and ordinary customer cannot impersonate the membership", () => {
    const p = player();
    for (const u of [customer, ownerB]) rejects(asUser(u, purchase(p)), "loyalty-owner-required");
    rejects(asUser(owner, purchase(p, randomUUID(), randomUUID(), memberB)), "loyalty-owner-required");
    rejects(`begin; set local role anon; ${purchase(p)}`, "permission denied");
    rejects(`begin; set local role service_role; ${purchase(p)}`, "permission denied");
    rejects(purchase(p), "loyalty-auth-required"); assert.equal(events(p), 0);
  });
  await check("manager/staff are not implicitly promoted to authorized MVP personnel", () => {
    const p = player();
    for (const role of ["manager", "staff"]) rejects(
      `begin; update public.venue_members set role='${role}' where id='${member}'; set local role authenticated; set local request.jwt.claim.sub='${owner}'; ${purchase(p)}`,
      "loyalty-owner-required");
    assert.equal(balance(p), 0);
  });
  await check("claimed owner cannot award stamps to their own player account", () => {
    const p = player(); sql(`update public.player_accounts set auth_user_id='${owner}',verified_at=now() where id='${p}';`);
    rejects(asUser(owner, purchase(p)), "loyalty-self-award-forbidden"); assert.equal(balance(p), 0);
  });
  await check("games opt-out, missing config, inactive venue, unknown player and bad input fail closed", () => {
    const p = player();
    for (const [setup, reason] of [
      [`update public.venue_module_settings set package='games',loyalty_enabled=false where venue_id='${a}';`, "loyalty-module-disabled"],
      [`delete from public.venue_module_settings where venue_id='${a}';`, "module-settings-unavailable"],
      [`delete from public.venue_loyalty_settings where venue_id='${a}';`, "loyalty-settings-unavailable"],
      [`update public.venues set is_active=false where id='${a}';`, "loyalty-venue-inactive"],
    ]) rejects(`begin; ${setup} set local role authenticated; set local request.jwt.claim.sub='${owner}'; ${purchase(p)}`, reason);
    rejects(asUser(owner, purchase(randomUUID())), "loyalty-player-not-found");
    rejects(asUser(owner, purchase(p, randomUUID(), " ")), "loyalty-invalid-request");
    rejects(asUser(owner, `select public.award_loyalty_purchase_stamp('${member}','${p}',null,'bad');`), "loyalty-invalid-request");
    assert.equal(balance(p), 0); assert.equal(events(p), 0);
  });
  await check("loyalty and games-plus-loyalty work with independent venue accounts and idempotency namespaces", () => {
    const p = player(), key = randomUUID(), ref = randomUUID();
    award(p, key, ref); award(p, key, ref, memberB, ownerB);
    assert.equal(balance(p, a), 1); assert.equal(balance(p, b), 1); assert.equal(events(p), 2);
    const ids = json(`select json_agg(id) from public.loyalty_accounts where player_account_id='${p}';`);
    assert.equal(new Set(ids).size, 2);
  });
  await check("threshold becomes ready without minting a coupon/redemption or touching XP", () => {
    const p = player(), before = sql("select count(*) from public.guest_xp_events;");
    assert.equal(award(p).reward_ready, false); assert.equal(award(p).reward_ready, false);
    const result = award(p); assert.equal(result.reward_ready, true); assert.equal(result.balance_after, 3);
    assert.equal(sql(`select count(*) from public.loyalty_reward_redemptions where player_account_id='${p}';`), "0");
    assert.equal(sql("select count(*) from public.guest_xp_events;"), before);
    assert.equal(sql(`select count(*) from public.guest_xp_accounts where player_account_id='${p}';`), "0");
  });
  await check("retry receipt preserves original balance/goal/reward snapshots", () => {
    const p = player(), key = randomUUID(), ref = randomUUID(); const first = award(p, key, ref); award(p);
    const replay = json(`begin; update public.venue_loyalty_settings set stamp_goal=9,reward_description='Changed' where venue_id='${a}';
      set local role authenticated; set local request.jwt.claim.sub='${owner}'; ${purchase(p, key, ref)} rollback;`);
    assert.equal(replay.event_id, first.event_id); assert.equal(replay.balance_after, 1); assert.equal(replay.stamp_goal, 3);
    assert.equal(balance(p), 2);
  });
  await check("RLS hides other venues and customers; all app roles lack direct balance/ledger writes", () => {
    const p = player(); award(p); award(p, randomUUID(), randomUUID(), memberB, ownerB);
    for (const table of ["loyalty_accounts", "loyalty_stamp_events", "loyalty_reward_redemptions"]) {
      assert.equal(sql(`select relrowsecurity from pg_class where oid='public.${table}'::regclass;`), "t");
      assert.equal(sql(asUser(owner, `select count(*) from public.${table} where venue_id='${b}';`)), "0");
      assert.equal(sql(asUser(customer, `select count(*) from public.${table};`)), "0");
      for (const role of ["anon", "authenticated", "service_role"]) {
        for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
          assert.equal(sql(`select has_table_privilege('${role}','public.${table}','${privilege}');`), "f");
        }
      }
    }
    rejects(asUser(customer, `update public.loyalty_accounts set stamp_balance=999 where player_account_id='${p}';`), "permission denied");
  });
  await check("audit cannot be updated, deleted or truncated even through an accidental privileged write", () => {
    for (const table of ["loyalty_stamp_events", "loyalty_reward_redemptions"]) {
      rejects(`update public.${table} set actor_role='owner';`, "loyalty-audit-immutable");
      rejects(`delete from public.${table};`, "loyalty-audit-immutable");
    }
    rejects("truncate public.loyalty_stamp_events;", "loyalty-audit-immutable");
  });
  await check("account/event/redemption foreign keys cannot mix venues or customers", () => {
    const p = player(), other = player(); const receipt = award(p); award(other, randomUUID(), randomUUID(), memberB, ownerB);
    rejects(`insert into public.loyalty_accounts(venue_id,player_account_id) values ('${a}','${p}');`, "duplicate key");
    rejects(`update public.loyalty_accounts set stamp_balance=-1 where id='${receipt.loyalty_account_id}';`, "check constraint");
    const redemption = (venue) => `insert into public.loyalty_reward_redemptions(
      loyalty_account_id,venue_id,player_account_id,stamp_cost,reward_description,idempotency_key,
      redemption_reference,actor_user_id,actor_member_id,actor_role)
      values ('${receipt.loyalty_account_id}','${venue}','${p}',3,'Local coffee','${randomUUID()}',
      '${randomUUID()}','${owner}','${member}','owner');`;
    rejects(redemption(b), "foreign key constraint");
    rejects(`insert into public.loyalty_stamp_events(
      loyalty_account_id,venue_id,player_account_id,event_type,stamp_delta,balance_before,balance_after,
      stamp_goal,reward_description,idempotency_key,transaction_reference,actor_user_id,actor_member_id,actor_role)
      values ('${receipt.loyalty_account_id}','${a}','${other}','purchase_stamp',1,0,1,3,'Local coffee',
      '${randomUUID()}','${randomUUID()}','${owner}','${member}','owner');`, "foreign key constraint");
    // Fixture-only future redemption; rollback proves row visibility without
    // adding any redemption API or persisting an unbalanced redemption.
    const visibility = sql(`begin; ${redemption(a)} set local role authenticated;
      set local request.jwt.claim.sub='${owner}';
      select count(*) from public.loyalty_reward_redemptions where player_account_id='${p}';
      set local request.jwt.claim.sub='${ownerB}';
      select count(*) from public.loyalty_reward_redemptions where player_account_id='${p}'; rollback;`);
    assert.deepEqual(visibility.split(/\r?\n/), ["1", "0"]);
  });
  await check("event failure rolls the account increment and account creation back", () => {
    const p = player();
    rejects(`begin; create function public.fixture_reject_stamp() returns trigger language plpgsql as $$ begin raise exception 'fixture-event-rejected'; end; $$;
      create trigger fixture_reject_stamp before insert on public.loyalty_stamp_events for each row execute function public.fixture_reject_stamp();
      set local role authenticated; set local request.jwt.claim.sub='${owner}'; ${purchase(p)}`, "fixture-event-rejected");
    assert.equal(balance(p), 0); assert.equal(events(p), 0);
    assert.equal(sql(`select count(*) from public.loyalty_accounts where player_account_id='${p}';`), "0");
  });

  for (const scenario of ["same-key", "same-purchase-new-key", "different-purchases", "conflicting-customer"]) {
    await check(`concurrent ${scenario}: database lock prevents double award/lost update`, async () => {
      const p = player(), other = player(), key = randomUUID(), ref = randomUUID();
      const one = new Session(), two = new Session();
      await one.exec(`${beginOwner()} ${purchase(p, key, ref)}`);
      const pid = await two.exec("select pg_backend_pid();");
      const text = purchase(scenario === "conflicting-customer" ? other : p,
        scenario === "same-purchase-new-key" || scenario === "different-purchases" ? randomUUID() : key,
        scenario === "different-purchases" ? randomUUID() : ref, member2);
      const waiting = two.exec(`${beginOwner(owner2)} ${text} commit;`);
      const checked = scenario === "conflicting-customer"
        ? waiting.then(() => assert.fail("Conflicting key unexpectedly succeeded"), (e) => assert.match(e.message, /loyalty-idempotency-conflict/))
        : waiting.then((value) => {
          const result = JSON.parse(value); assert.equal(result.duplicate, scenario !== "different-purchases");
        });
      await blocked(pid); await one.exec("commit;"); await checked;
      assert.equal(balance(p), scenario === "different-purchases" ? 2 : 1);
      assert.equal(balance(other), 0); assert.equal(events(p), scenario === "different-purchases" ? 2 : 1);
      one.close(); two.close();
    });
  }
  await check("PER_ITEM concurrent duplicate receipts credit the declared quantity exactly once", async () => {
    sql(`update public.venue_loyalty_settings set campaign_model='PER_ITEM' where venue_id='${a}';`);
    const p = player(), key = randomUUID(), ref = randomUUID(), one = new Session(), two = new Session();
    await one.exec(`${beginOwner()} ${purchase(p, key, ref, member, 3)}`);
    const pid = await two.exec("select pg_backend_pid();");
    const waiting = two.exec(`${beginOwner(owner2)} ${purchase(p, key, ref, member2, 3)} commit;`);
    await blocked(pid); await one.exec("commit;"); const result = JSON.parse(await waiting);
    assert.equal(result.duplicate, true); assert.equal(result.stamps_awarded, 3);
    assert.equal(balance(p), 3); assert.equal(events(p), 1); one.close(); two.close();
    sql(`update public.venue_loyalty_settings set campaign_model='PER_PURCHASE' where venue_id='${a}';`);
  });
  await check("concurrent campaign edit holds/waits on the actual model used by the award", async () => {
    const p = player(), one = new Session(), two = new Session();
    await one.exec(`begin; update public.venue_loyalty_settings set campaign_model='PER_ITEM' where venue_id='${a}';`);
    const pid = await two.exec("select pg_backend_pid();");
    const waiting = two.exec(`${beginOwner()} ${purchase(p, randomUUID(), randomUUID(), member, 3)} commit;`);
    await blocked(pid); await one.exec("commit;"); assert.equal(JSON.parse(await waiting).stamps_awarded, 3);
    await one.exec(`${beginOwner()} ${purchase(p, randomUUID(), randomUUID(), member, 2)}`);
    const change = two.exec(`update public.venue_loyalty_settings set campaign_model='PER_PURCHASE' where venue_id='${a}';`);
    await blocked(pid); await one.exec("commit;"); await change;
    assert.equal(balance(p), 5); one.close(); two.close();
  });
  for (const kind of ["module", "membership", "venue"]) {
    await check(`concurrent ${kind} revocation wins: waiting award writes nothing`, async () => {
      const p = player(), one = new Session(), two = new Session();
      const change = kind === "module" ? `update public.venue_module_settings set package='games',loyalty_enabled=false where venue_id='${a}';`
        : kind === "membership" ? `update public.venue_members set role='staff' where id='${member}';`
          : `update public.venues set is_active=false where id='${a}';`;
      await one.exec(`begin; ${change}`);
      const pid = await two.exec("select pg_backend_pid();");
      const reason = kind === "module" ? "loyalty-module-disabled" : kind === "membership" ? "loyalty-owner-required" : "loyalty-venue-inactive";
      const waiting = two.exec(`${beginOwner()} ${purchase(p)} commit;`).then(
        () => assert.fail("Revoked context unexpectedly awarded"), (e) => assert.ok(e.message.includes(reason)));
      await blocked(pid); await one.exec("commit;"); await waiting;
      assert.equal(balance(p), 0); assert.equal(events(p), 0);
      sql(`update public.venue_module_settings set package='loyalty' where venue_id='${a}';
        update public.venue_members set role='owner' where id='${member}'; update public.venues set is_active=true where id='${a}';`);
      one.close(); two.close();
    });
    await check(`award wins: ${kind} revocation waits until audit and balance commit`, async () => {
      const p = player(), one = new Session(), two = new Session();
      await one.exec(`${beginOwner()} ${purchase(p)}`);
      const pid = await two.exec("select pg_backend_pid();");
      const change = kind === "module" ? `update public.venue_module_settings set package='games',loyalty_enabled=false where venue_id='${a}';`
        : kind === "membership" ? `update public.venue_members set role='staff' where id='${member}';`
          : `update public.venues set is_active=false where id='${a}';`;
      const waiting = two.exec(change); await blocked(pid); await one.exec("commit;"); await waiting;
      assert.equal(balance(p), 1); assert.equal(events(p), 1);
      sql(`update public.venue_module_settings set package='loyalty' where venue_id='${a}';
        update public.venue_members set role='owner' where id='${member}'; update public.venues set is_active=true where id='${a}';`);
      one.close(); two.close();
    });
  }
  await check("Google first claim/recovery keep stable loyalty; no anonymous balance/verification merge", () => {
    const p = player(), google = randomUUID(); award(p);
    sql(`insert into auth.users(id,email,email_confirmed_at) values ('${google}','fixture@example.invalid',now());
      insert into auth.identities(user_id,provider) values ('${google}','google');`);
    const first = json(`select public.claim_player_account('${p}','${google}');`);
    assert.equal(first.ok, true); assert.equal(first.id, p); assert.equal(balance(p), 1);
    const next = player(); award(next);
    const recovered = json(`select public.claim_player_account('${next}','${google}');`);
    assert.equal(recovered.ok, true); assert.equal(recovered.id, p);
    assert.equal(sql(`select player_account_id from public.player_account_guests where guest_id='${next}';`), p);
    assert.equal(balance(p), 1); assert.equal(balance(next), 1); // Existing anti-merge policy, unchanged.
    assert.equal(sql(`select count(*) from public.guest_venue_verifications where guest_id in ('${p}','${next}');`), "0");
  });
  await check("actor audit survives membership revocation; revoked owner cannot replay the purchase", () => {
    const p = player(), key = randomUUID(), ref = randomUUID(); const receipt = award(p, key, ref, member2, owner2);
    sql(`delete from public.venue_members where id='${member2}';`);
    rejects(asUser(owner2, purchase(p, key, ref, member2)), "loyalty-owner-required");
    assert.equal(sql(`select actor_member_id from public.loyalty_stamp_events where id='${receipt.event_id}';`), member2);
  });
  await check("ledger/account totals reconcile and RPC search_path/execute privileges are least privilege", () => {
    assert.equal(sql(`select count(*) from public.loyalty_accounts la where
      la.stamp_balance <> (select coalesce(sum(e.stamp_delta),0) from public.loyalty_stamp_events e where e.loyalty_account_id=la.id)
      or la.lifetime_stamps_earned <> (select coalesce(sum(e.stamp_delta),0) from public.loyalty_stamp_events e where e.loyalty_account_id=la.id and e.stamp_delta>0);`), "0");
    const meta = json(`select json_build_object('definer',prosecdef,'config',proconfig,'args',pg_get_function_identity_arguments(oid))
      from pg_proc where oid='public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text,integer)'::regprocedure;`);
    assert.equal(meta.definer, true); assert.ok(meta.config.includes('search_path=""'));
    assert.doesNotMatch(meta.args, /actor|venue_id|stamp_count|stamp_delta/);
    for (const role of ["anon", "service_role"]) assert.equal(sql(`select has_function_privilege('${role}','public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text,integer)','execute');`), "f");
    assert.equal(sql("select has_function_privilege('authenticated','public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text,integer)','execute');"), "t");
  });
  sql(fs.readFileSync(new URL("20261124180000_v2_loyalty_customer_codes.sql", dir), "utf8"));
  console.log("PASS customer-code follow-up compiles after all foundation migrations");
  member2 = sql(`insert into public.venue_members(venue_id,user_id,role) values ('${a}','${owner2}','owner') returning id;`);
  const tableA = sql(`insert into public.venue_tables(venue_id,name) values ('${a}','Code fixture A') returning id;`);
  const tableB = sql(`insert into public.venue_tables(venue_id,name) values ('${b}','Code fixture B') returning id;`);
  const hash = () => createHash("sha256").update(randomUUID()).digest("hex");
  function codeCustomer() {
    const p = player();
    sql(`insert into public.guest_table_sessions(guest_id,venue_table_id) values ('${p}','${tableA}');`);
    return p;
  }
  function issue(p, session = null, codeHash = hash()) {
    const result = json(`begin; set local role service_role;
      select public.issue_loyalty_customer_code('${p}','loyalty_a','${codeHash}',${session ? `'${session}'` : "null"}); commit;`);
    assert.equal(result.ok, true); return codeHash;
  }
  const codePurchase = (h, key = randomUUID(), ref = randomUUID(), qty = 1, m = member, model = "PER_PURCHASE") =>
    `select public.award_loyalty_stamp_with_code('${m}','${h}','${key}',${quote(ref)},${qty},'${model}');`;
  const preview = (h, u = owner, m = member) => json(asUser(u, `select public.preview_loyalty_customer_code('${m}','${h}');`));
  const codeAward = (h, key, ref, qty, m = member, u = owner, model = "PER_PURCHASE") => json(asUser(u, codePurchase(h,key,ref,qty,m,model)));
  await check("80-bit-code hashes are private; only service can issue, only owner can preview/consume", () => {
    for (const role of ["anon","authenticated","service_role"]) {
      assert.equal(sql(`select has_table_privilege('${role}','public.loyalty_customer_codes','SELECT');`), "f");
      assert.equal(sql(`select has_table_privilege('${role}','public.loyalty_customer_codes','INSERT');`), "f");
      assert.equal(sql(`select has_function_privilege('${role}','public.award_loyalty_purchase_stamp(uuid,uuid,uuid,text,integer)','execute');`), "f");
      assert.equal(sql(`select has_function_privilege('${role}','public.lock_loyalty_code_customer(uuid,uuid,uuid,uuid)','execute');`), "f");
    }
    assert.equal(sql("select has_function_privilege('authenticated','public.issue_loyalty_customer_code(uuid,text,text,uuid)','execute');"), "f");
    assert.equal(sql("select has_function_privilege('service_role','public.issue_loyalty_customer_code(uuid,text,text,uuid)','execute');"), "t");
    const p=codeCustomer(), h=issue(p), data=preview(h);
    assert.equal(data.ok,true); assert.equal(data.balance,0); assert.equal(data.campaignModel,"PER_PURCHASE");
    assert.equal(JSON.stringify(data).includes(p),false);
    assert.equal(sql(`select extract(epoch from expires_at-created_at) from public.loyalty_customer_codes where code_hash='${h}';`), "180.000000");
    assert.equal(sql(`select count(*) from public.guest_venue_verifications where guest_id='${p}';`), "0");
  });
  await check("code preview never grants stamps; consume is single-use with exact idempotent receipt recovery", () => {
    const p=codeCustomer(), h=issue(p), key=randomUUID(), ref=randomUUID();
    preview(h); preview(h); assert.equal(balance(p),0);
    const first=codeAward(h,key,ref,3); assert.equal(first.stamps_awarded,1); assert.equal(balance(p),1);
    rejects(asUser(owner,codePurchase(h,randomUUID(),ref,3)),"loyalty-code-used");
    rejects(asUser(owner,codePurchase(h,key,ref,4)),"loyalty-idempotency-conflict");
    sql(`update public.loyalty_customer_codes set created_at=now()-interval '5 minutes',expires_at=now()-interval '2 minutes' where code_hash='${h}';
      update public.guest_table_sessions set status='ended',ended_at=now() where guest_id='${p}';`);
    const retry=codeAward(h,key,ref,3); assert.equal(retry.duplicate,true); assert.equal(retry.event_id,first.event_id);
    assert.equal(balance(p),1); assert.equal(events(p),1);
  });
  await check("codes reject foreign owners, wrong venue, stale guests and changed table venue", () => {
    const p=codeCustomer(), h=issue(p);
    rejects(asUser(ownerB,`select public.preview_loyalty_customer_code('${memberB}','${h}');`),"loyalty-code-invalid");
    rejects(asUser(customer,codePurchase(h)),"loyalty-owner-required");
    rejects(asUser(ownerB,codePurchase(h,randomUUID(),randomUUID(),1,memberB)),"loyalty-code-invalid");
    sql(`update public.guest_table_sessions set last_seen_at=now()-interval '3 minutes' where guest_id='${p}';`);
    rejects(asUser(owner,codePurchase(h)),"loyalty-code-session-required");
    sql(`update public.guest_table_sessions set last_seen_at=now(),venue_table_id='${tableB}' where guest_id='${p}';`);
    rejects(asUser(owner,codePurchase(h)),"loyalty-code-session-required"); assert.equal(balance(p),0);
  });
  await check("expired codes, renewal invalidation and per-guest issuance cooldown are enforced", () => {
    const p=codeCustomer(), h=issue(p);
    assert.throws(()=>issue(p),/loyalty-code-throttled/);
    sql(`update public.loyalty_customer_codes set created_at=now()-interval '20 seconds',expires_at=now()+interval '160 seconds' where code_hash='${h}';`);
    const next=issue(p); assert.equal(preview(next).ok,true);
    rejects(asUser(owner,codePurchase(h)),"loyalty-code-invalid");
    sql(`update public.loyalty_customer_codes set created_at=now()-interval '5 minutes',expires_at=now()-interval '2 minutes' where code_hash='${next}';`);
    rejects(asUser(owner,codePurchase(next)),"loyalty-code-invalid"); assert.equal(balance(p),0);
  });
  await check("verified customers need their current player session; revocation/logout invalidates unused codes", () => {
    const p=codeCustomer(), google=randomUUID();
    sql(`insert into auth.users(id) values ('${google}'); update public.player_accounts set auth_user_id='${google}',verified_at=now() where id='${p}';`);
    assert.throws(()=>issue(p),/loyalty-player-session-required/);
    const session=sql(`insert into public.player_auth_sessions(player_account_id,token_hash,expires_at) values ('${p}','${hash()}',now()+interval '1 day') returning id;`);
    const h=issue(p,session);
    sql(`update public.player_auth_sessions set revoked_at=now() where id='${session}';`);
    rejects(asUser(owner,codePurchase(h)),"loyalty-player-session-required"); assert.equal(balance(p),0);
  });
  await check("recovery cannot retarget an issued anonymous customer's code to another stable account", () => {
    const p=codeCustomer(), target=player(), h=issue(p);
    sql(`update public.player_account_guests set player_account_id='${target}' where guest_id='${p}';`);
    rejects(asUser(owner,codePurchase(h)),"loyalty-code-invalid"); assert.equal(balance(target),0);
  });
  await check("PER_ITEM preview and explicit campaign expectation are checked atomically", () => {
    const p=codeCustomer(), h=issue(p);
    sql(`update public.venue_loyalty_settings set campaign_model='PER_ITEM' where venue_id='${a}';`);
    assert.equal(preview(h).campaignModel,"PER_ITEM");
    rejects(asUser(owner,codePurchase(h)),"loyalty-campaign-changed");
    assert.equal(codeAward(h,undefined,undefined,3,member,owner,"PER_ITEM").stamps_awarded,3);
    assert.equal(balance(p),3); sql(`update public.venue_loyalty_settings set campaign_model='PER_PURCHASE' where venue_id='${a}';`);
  });
  for(const sameKey of [true,false]) await check(`concurrent code use: ${sameKey?"same-key replay":"different-key rejection"}`,async()=>{
    const p=codeCustomer(),h=issue(p),key=randomUUID(),ref=randomUUID(),one=new Session(),two=new Session();
    await one.exec(`${beginOwner()} ${codePurchase(h,key,ref)}`);
    const pid=await two.exec("select pg_backend_pid();");
    const waiting=two.exec(`${beginOwner(owner2)} ${codePurchase(h,sameKey?key:randomUUID(),ref,1,member2)} commit;`);
    const checked=sameKey?waiting.then(v=>assert.equal(JSON.parse(v).duplicate,true))
      :waiting.then(()=>assert.fail("Code reused"),e=>assert.match(e.message,/loyalty-code-used/));
    await blocked(pid);await one.exec("commit;");await checked;
    assert.equal(balance(p),1);assert.equal(events(p),1);one.close();two.close();
  });
  await check("ledger failure rolls code consumption and balance back together",()=>{
    const p=codeCustomer(),h=issue(p);
    rejects(`begin; create function public.fixture_code_failure() returns trigger language plpgsql as $$ begin raise exception 'fixture-failure'; end $$;
      create trigger fixture_code_failure before insert on public.loyalty_stamp_events for each row execute function public.fixture_code_failure();
      set local role authenticated;set local request.jwt.claim.sub='${owner}';${codePurchase(h)}`,"fixture-failure");
    assert.equal(balance(p),0);assert.equal(preview(h).ok,true);
  });
  await check("TTL expiring during account contention rolls the actual award back",async()=>{
    const p=codeCustomer(),h=issue(p),one=new Session(),two=new Session();
    sql(`insert into public.loyalty_accounts(venue_id,player_account_id) values ('${a}','${p}');
      update public.loyalty_customer_codes set expires_at=clock_timestamp()+interval '1 second' where code_hash='${h}';`);
    await one.exec(`begin;select id from public.loyalty_accounts where player_account_id='${p}' for update;`);
    const pid=await two.exec("select pg_backend_pid();");
    const waiting=two.exec(`${beginOwner()} ${codePurchase(h)} commit;`).then(()=>assert.fail("Expired code awarded"),e=>assert.match(e.message,/loyalty-code-invalid/));
    await blocked(pid);await new Promise(ok=>setTimeout(ok,1100));await one.exec("commit;");await waiting;
    assert.equal(balance(p),0);assert.equal(events(p),0);
    assert.equal(sql(`select consumed_at is null from public.loyalty_customer_codes where code_hash='${h}';`),"t");one.close();two.close();
  });
  await check("player-session expiry during account contention cannot consume the code or award",async()=>{
    const p=codeCustomer(),google=randomUUID(),one=new Session(),two=new Session();
    sql(`insert into auth.users(id) values ('${google}');update public.player_accounts set auth_user_id='${google}',verified_at=now() where id='${p}';`);
    const session=sql(`insert into public.player_auth_sessions(player_account_id,token_hash,expires_at) values ('${p}','${hash()}',now()+interval '1 day') returning id;`);
    const h=issue(p,session);
    sql(`insert into public.loyalty_accounts(venue_id,player_account_id) values ('${a}','${p}');
      update public.player_auth_sessions set expires_at=clock_timestamp()+interval '2 seconds' where id='${session}';`);
    await one.exec(`begin;select id from public.loyalty_accounts where player_account_id='${p}' for update;`);
    const pid=await two.exec("select pg_backend_pid();");
    const waiting=two.exec(`${beginOwner()} ${codePurchase(h)} commit;`).then(()=>assert.fail("Expired player session awarded"),e=>assert.match(e.message,/loyalty-player-session-required/));
    await blocked(pid);await new Promise(ok=>setTimeout(ok,2100));await one.exec("commit;");await waiting;
    assert.equal(balance(p),0);assert.equal(events(p),0);
    assert.equal(sql(`select consumed_at is null from public.loyalty_customer_codes where code_hash='${h}';`),"t");one.close();two.close();
  });
  sql(fs.readFileSync(new URL("20261124190000_v2_customer_loyalty_balance.sql", dir), "utf8"));
  const readSQL=(p,session=null)=>`select public.read_guest_loyalty_card('${p}',${session?`'${session}'`:"null"});`;
  const readCard=(p,session=null)=>json(`begin;set local role service_role;${readSQL(p,session)}commit;`);
  await check("new authorized customer has a genuine zero balance without creating an account",()=>{
    const p=codeCustomer(),before=sql("select count(*) from public.loyalty_accounts;");
    const card=readCard(p);
    assert.equal(card.ok,true);assert.equal(card.venueSlug,"loyalty_a");assert.equal(card.venueName,"Local A");
    assert.equal(card.stampCount,0);assert.equal(card.hasAccount,false);assert.equal(card.stampGoal,3);
    assert.equal(card.rewardDescription,"Local coffee");assert.equal(card.campaignModel,"PER_PURCHASE");
    assert.ok(Date.parse(card.checkedAt));assert.equal(sql("select count(*) from public.loyalty_accounts;"),before);
    assert.equal(card.player_account_id,undefined);assert.equal(card.venue_id,undefined);
  });
  await check("read returns committed owner-awarded stamps and current venue settings",()=>{
    const p=codeCustomer(),h=issue(p);codeAward(h,undefined,undefined,4);
    assert.equal(readCard(p).stampCount,1);assert.equal(readCard(p).hasAccount,true);
    sql(`update public.venue_loyalty_settings set campaign_model='PER_ITEM',stamp_goal=7,reward_description='Updated reward' where venue_id='${a}';`);
    const result=readCard(p);assert.equal(result.campaignModel,"PER_ITEM");assert.equal(result.stampGoal,7);assert.equal(result.rewardDescription,"Updated reward");
    sql(`update public.venue_loyalty_settings set campaign_model='PER_PURCHASE',stamp_goal=3,reward_description='Local coffee' where venue_id='${a}';`);
  });
  await check("balance read isolates other customers and another venue of the same stable account",()=>{
    const p=codeCustomer(),other=codeCustomer();codeAward(issue(p));codeAward(issue(other));
    sql(`update public.loyalty_accounts set stamp_balance=19,lifetime_stamps_earned=19 where venue_id='${a}' and player_account_id='${other}';
      insert into public.loyalty_accounts(venue_id,player_account_id,stamp_balance,lifetime_stamps_earned) values ('${b}','${p}',42,42);`);
    assert.equal(readCard(p).stampCount,1);assert.equal(readCard(other).stampCount,19);
    sql(`update public.guest_table_sessions set venue_table_id='${tableB}' where guest_id='${p}';`);
    assert.equal(readCard(p).stampCount,42);assert.equal(readCard(p).venueSlug,"loyalty_b");
  });
  await check("an existing zero account is distinct from a missing account, not a read failure",()=>{
    const p=codeCustomer();sql(`insert into public.loyalty_accounts(venue_id,player_account_id) values ('${a}','${p}');`);
    assert.equal(readCard(p).stampCount,0);assert.equal(readCard(p).hasAccount,true);
  });
  await check("missing schema/settings/package or disabled loyalty never becomes zero",()=>{
    const p=codeCustomer();
    for(const [setup,reason]of[
      ["alter table public.loyalty_accounts rename to fixture_unavailable_accounts;","does not exist"],
      [`delete from public.venue_loyalty_settings where venue_id='${a}';`,"loyalty-settings-unavailable"],
      [`delete from public.venue_module_settings where venue_id='${a}';`,"module-settings-unavailable"],
      [`update public.venue_module_settings set package='games',loyalty_enabled=false where venue_id='${a}';`,"loyalty-module-disabled"],
      [`update public.venues set is_active=false where id='${a}';`,"loyalty-venue-inactive"],
    ]) rejects(`begin;${setup}set local role service_role;${readSQL(p)}`,reason);
  });
  await check("invalid guest, stale/inactive table and missing stable mapping cannot read",()=>{
    rejects(`begin;set local role service_role;${readSQL(randomUUID())}`,"loyalty-auth-required");
    const p=codeCustomer();
    for(const setup of [
      `update public.guest_table_sessions set last_seen_at=now()-interval '3 minutes' where guest_id='${p}';`,
      `update public.venue_tables set is_active=false where id='${tableA}';`,
    ]) rejects(`begin;${setup}set local role service_role;${readSQL(p)}`,"loyalty-code-session-required");
    rejects(`begin;delete from public.player_account_guests where guest_id='${p}';set local role service_role;${readSQL(p)}`,"loyalty-code-session-required");
  });
  await check("verified account balance requires a live matching player session and survives Google recovery",()=>{
    const p=codeCustomer(),google=randomUUID();codeAward(issue(p));
    sql(`insert into auth.users(id,email,email_confirmed_at) values ('${google}','balance-fixture@example.invalid',now());
      insert into auth.identities(user_id,provider) values ('${google}','google');`);
    assert.equal(json(`select public.claim_player_account('${p}','${google}');`).id,p);
    rejects(`begin;set local role service_role;${readSQL(p)}`,"loyalty-player-session-required");
    const session=sql(`insert into public.player_auth_sessions(player_account_id,token_hash,expires_at) values ('${p}','${hash()}',now()+interval '1 day') returning id;`);
    assert.equal(readCard(p,session).stampCount,1);
    const next=codeCustomer();
    assert.equal(json(`select public.claim_player_account('${next}','${google}');`).id,p);
    assert.equal(readCard(next,session).stampCount,1);
    for(const setup of [
      `update public.player_auth_sessions set revoked_at=now() where id='${session}';`,
      `update public.player_auth_sessions set created_at=now()-interval '2 days',expires_at=now()-interval '1 day' where id='${session}';`,
    ]) rejects(`begin;${setup}set local role service_role;${readSQL(next,session)}`,"loyalty-player-session-required");
    const stranger=codeCustomer(),strangerAuth=randomUUID();
    sql(`insert into auth.users(id)values('${strangerAuth}');update public.player_accounts set auth_user_id='${strangerAuth}',verified_at=now() where id='${stranger}';`);
    rejects(`begin;set local role service_role;${readSQL(stranger,session)}`,"loyalty-player-session-required");
    assert.equal(sql(`select count(*) from public.guest_venue_verifications where guest_id in ('${p}','${next}');`),"0");
  });
  await check("balance read exposes no browser RPC or account/venue selector",()=>{
    for(const role of ["anon","authenticated"]) assert.equal(sql(`select has_function_privilege('${role}','public.read_guest_loyalty_card(uuid,uuid)','execute');`),"f");
    assert.equal(sql("select has_function_privilege('service_role','public.read_guest_loyalty_card(uuid,uuid)','execute');"),"t");
    const row=json("select json_build_object('definer',prosecdef,'config',proconfig,'args',pg_get_function_identity_arguments(oid)) from pg_proc where oid='public.read_guest_loyalty_card(uuid,uuid)'::regprocedure;");
    assert.equal(row.definer,true);assert.ok(row.config.includes('search_path=""'));assert.doesNotMatch(row.args,/venue|player_account/);
  });
  await check("customer session expiry while a balance read waits cannot reveal the balance",async()=>{
    const p=codeCustomer(),auth=randomUUID(),one=new Session(),two=new Session();
    sql(`insert into auth.users(id)values('${auth}');update public.player_accounts set auth_user_id='${auth}',verified_at=now() where id='${p}';
      insert into public.loyalty_accounts(venue_id,player_account_id)values('${a}','${p}');`);
    const session=sql(`insert into public.player_auth_sessions(player_account_id,token_hash,expires_at)values('${p}','${hash()}',now()+interval '2 seconds')returning id;`);
    await one.exec(`begin;select id from public.loyalty_accounts where player_account_id='${p}' for update;`);
    const pid=await two.exec("select pg_backend_pid();");
    const reading=two.exec(`begin;set local role service_role;${readSQL(p,session)}commit;`).then(()=>assert.fail("Expired session read balance"),e=>assert.match(e.message,/loyalty-player-session-required/));
    await blocked(pid);await new Promise(ok=>setTimeout(ok,2100));await one.exec("commit;");await reading;one.close();two.close();
  });
  sql(fs.readFileSync(new URL("20261124200000_v2_loyalty_reward_rights.sql",dir),"utf8"));
  sql(fs.readFileSync(new URL("20261124210000_v2_loyalty_redemption_receipt.sql",dir),"utf8"));
  const campaignSQL=(goal,description="Fixture gift",model="PER_ITEM",m=member)=>
    `select public.set_owner_loyalty_campaign('${m}',${goal},${quote(description)},'${model}');`;
  const campaign=(goal,description,model)=>json(asUser(owner,campaignSQL(goal,description,model)));
  const rights=(p,v=a)=>json(`select coalesce(json_agg(r order by earned_at,id),'[]'::json) from public.loyalty_rewards r where player_account_id='${p}' and venue_id='${v}';`);
  const available=p=>json(`begin;set local role service_role;select public.read_guest_loyalty_rewards('${p}',null);commit;`);
  function freshCode(p,session=null) {
    sql(`update public.guest_table_sessions set last_seen_at=now() where guest_id='${p}' and status='active';
      update public.loyalty_customer_codes set created_at=now()-interval '20 seconds',expires_at=now()+interval '160 seconds' where guest_id='${p}';`);
    return issue(p,session);
  }
  const redeemSQL=(h,r,key=randomUUID(),ref=randomUUID(),m=member)=>
    `select public.redeem_loyalty_reward_with_code('${m}','${h}','${r}','${key}',${quote(ref)});`;
  const redeem=(h,r,key,ref,m=member,u=owner)=>json(asUser(u,redeemSQL(h,r,key,ref,m)));
  function earn(qty=5,goal=5) {
    campaign(goal);const p=codeCustomer(),stampCode=issue(p),key=randomUUID(),ref=randomUUID();
    const receipt=codeAward(stampCode,key,ref,qty,member,owner,"PER_ITEM");
    return {p,stampCode,key,ref,receipt,rewards:rights(p)};
  }
  await check("migration adopts prior unconverted stamps without fabricating staff audit",()=>{
    assert.ok(Number(sql("select count(*) from public.loyalty_rewards where source_kind='migration_backfill';"))>0);
    assert.equal(sql("select count(*) from public.loyalty_rewards where source_kind='migration_backfill' and actor_user_id is not null;"),"0");
    assert.equal(sql("select count(*) from public.loyalty_accounts a join public.venue_loyalty_settings s on s.venue_id=a.venue_id where a.stamp_balance>=s.stamp_goal;"),"0");
  });
  for(const goal of [5,8,10]) await check(`target ${goal}: one 20-item purchase allocates all rewards and retains remainder`,()=>{
    const f=earn(20,goal);assert.equal(f.rewards.length,Math.floor(20/goal));assert.equal(balance(f.p),20%goal);
    assert.equal(f.receipt.rewards_earned,Math.floor(20/goal));assert.equal(f.receipt.balance_after,20%goal);
    assert.equal(f.receipt.stamps_awarded,20);assert.equal(available(f.p).availableRewardsCount,f.rewards.length);
    for(const r of f.rewards){assert.equal(r.stamp_goal,goal);assert.equal(r.campaign_model,"PER_ITEM");assert.equal(r.reward_description,"Fixture gift");
      assert.equal(r.actor_user_id,owner);assert.equal(r.actor_member_id,member);assert.equal(r.source_kind,"purchase");assert.ok(r.source_stamp_event_id);}
    const retry=codeAward(f.stampCode,f.key,f.ref,20,member,owner,"PER_ITEM");assert.equal(retry.duplicate,true);
    assert.equal(rights(f.p).length,f.rewards.length);assert.equal(balance(f.p),20%goal);
  });
  await check("PER_PURCHASE still awards one stamp, creating exactly one right on the owner's target",()=>{
    campaign(5,"Purchase gift","PER_PURCHASE");const p=codeCustomer();
    for(let i=0;i<5;i++)codeAward(freshCode(p),randomUUID(),randomUUID(),20,member,owner,"PER_PURCHASE");
    assert.equal(rights(p).length,1);assert.equal(rights(p)[0].stamp_goal,5);assert.equal(balance(p),0);
    assert.equal(sql(`select lifetime_stamps_earned from public.loyalty_accounts where venue_id='${a}' and player_account_id='${p}';`),"5");
  });
  await check("campaign edits retain absolute pending stamps and never alter already-earned terms",()=>{
    campaign(5,"Old gift","PER_ITEM");const p=codeCustomer();codeAward(issue(p),undefined,undefined,7,member,owner,"PER_ITEM");
    const old=rights(p)[0];assert.equal(balance(p),2);
    campaign(8,"New gift","PER_PURCHASE");assert.equal(balance(p),2);assert.equal(rights(p).length,1);
    codeAward(freshCode(p),undefined,undefined,20,member,owner,"PER_PURCHASE");assert.equal(balance(p),3);
    campaign(3,"Smaller target gift","PER_ITEM");assert.equal(balance(p),0);assert.equal(rights(p).length,2);
    const after=rights(p).find(r=>r.id===old.id);assert.deepEqual(after,old);
    const newRight=rights(p).find(r=>r.id!==old.id);assert.equal(newRight.stamp_goal,3);assert.equal(newRight.reward_description,"Smaller target gift");
    assert.equal(newRight.source_kind,"campaign_change");assert.equal(newRight.actor_user_id,owner);
    campaign(3,"Smaller target gift","PER_ITEM");assert.equal(rights(p).length,2);
  });
  await check("pending stamps are not reset or spent when the owner increases the goal",()=>{
    campaign(5,"First");const p=codeCustomer();codeAward(issue(p),undefined,undefined,4,member,owner,"PER_ITEM");
    campaign(10,"Second");assert.equal(balance(p),4);assert.equal(rights(p).length,0);
    codeAward(freshCode(p),undefined,undefined,20,member,owner,"PER_ITEM");assert.equal(rights(p).length,2);assert.equal(balance(p),4);
    assert.ok(rights(p).every(r=>r.stamp_goal===10&&r.reward_description==="Second"));
  });
  await check("campaign settings only accept owner RPC writes, with no package or cross-venue escalation",()=>{
    rejects(asUser(owner,`update public.venue_loyalty_settings set stamp_goal=1 where venue_id='${a}';`),"permission denied");
    rejects(asUser(customer,campaignSQL(5)),"loyalty-owner-required");
    rejects(asUser(ownerB,campaignSQL(5)),"loyalty-owner-required");
    rejects(asUser(owner,campaignSQL(5,"X","PER_ITEM",memberB)),"loyalty-owner-required");
    rejects(asUser(owner,campaignSQL(0)),"loyalty-invalid-campaign");rejects(asUser(owner,campaignSQL(31)),"loyalty-invalid-campaign");
    rejects(asUser(owner,campaignSQL(5," ")),"loyalty-invalid-campaign");
  });
  await check("redemption uses earned snapshot, not today's goal/gift; no second stamp debit",()=>{
    const f=earn(7,5),r=f.rewards[0];campaign(10,"Changed after earning");const before=balance(f.p);
    const result=redeem(freshCode(f.p),r.id,undefined,"redeem-snapshot");
    assert.equal(result.duplicate,false);assert.equal(result.stampCost,5);assert.equal(result.rewardDescription,"Fixture gift");
    assert.equal(balance(f.p),before);assert.equal(rights(f.p).length,1);assert.equal(available(f.p).availableRewardsCount,0);
    const row=json(`select row_to_json(d)from public.loyalty_reward_redemptions d where reward_id='${r.id}';`);
    assert.equal(row.actor_user_id,owner);assert.equal(row.actor_member_id,member);assert.equal(row.venue_id,a);
    assert.equal(row.player_account_id,f.p);assert.equal(row.redemption_reference,"redeem-snapshot");assert.ok(Date.parse(row.redeemed_at));
  });
  await check("same redemption retries safely; new keys cannot spend an already-used right",()=>{
    const f=earn(),r=f.rewards[0],h=freshCode(f.p),key=randomUUID(),ref=randomUUID();const first=redeem(h,r.id,key,ref);
    const retry=redeem(h,r.id,key,ref);assert.equal(retry.duplicate,true);assert.equal(retry.redemptionId,first.redemptionId);
    rejects(asUser(owner,redeemSQL(h,r.id,randomUUID(),ref)),"loyalty-code-used");
    const next=freshCode(f.p);rejects(asUser(owner,redeemSQL(next,r.id,randomUUID(),randomUUID())),"loyalty-reward-already-used");
    const recovered=redeem(next,r.id,key,ref);assert.equal(recovered.duplicate,true);assert.equal(recovered.redemptionId,first.redemptionId);
    assert.equal(sql(`select count(*)from public.loyalty_reward_redemptions where reward_id='${r.id}';`),"1");
  });
  await check("expired unused codes reject redemption; exact committed receipt survives TTL/logout",()=>{
    const f=earn(),r=f.rewards[0],expired=freshCode(f.p);
    sql(`update public.loyalty_customer_codes set created_at=now()-interval '5 minutes',expires_at=now()-interval '2 minutes' where code_hash='${expired}';`);
    rejects(asUser(owner,redeemSQL(expired,r.id)),"loyalty-code-invalid");assert.equal(available(f.p).availableRewardsCount,1);
    const h=freshCode(f.p),key=randomUUID(),ref=randomUUID(),first=redeem(h,r.id,key,ref);
    sql(`update public.loyalty_customer_codes set created_at=now()-interval '5 minutes',expires_at=now()-interval '2 minutes' where code_hash='${h}';
      update public.guest_table_sessions set status='ended',ended_at=now()where guest_id='${f.p}';`);
    const repeat=redeem(h,r.id,key,ref);assert.equal(repeat.duplicate,true);assert.equal(repeat.redemptionId,first.redemptionId);
  });
  await check("idempotency/reference collisions cannot redirect a redemption to another right",()=>{
    const f=earn(10),[r1,r2]=f.rewards,h=freshCode(f.p),key=randomUUID(),ref=randomUUID();redeem(h,r1.id,key,ref);
    const next=freshCode(f.p);
    rejects(asUser(owner,redeemSQL(next,r2.id,key,ref)),"loyalty-idempotency-conflict");
    rejects(asUser(owner,redeemSQL(next,r2.id,randomUUID(),ref)),"loyalty-redemption-conflict");
    assert.equal(available(f.p).availableRewardsCount,1);
  });
  await check("customer, manager/staff and foreign owners cannot redeem; another customer's reward is hidden",()=>{
    const f=earn(),h=freshCode(f.p),r=f.rewards[0];
    for(const u of [customer,ownerB])rejects(asUser(u,redeemSQL(h,r.id)),"loyalty-owner-required");
    for(const role of ["manager","staff"])rejects(`begin;update public.venue_members set role='${role}' where id='${member}';
      set local role authenticated;set local request.jwt.claim.sub='${owner}';${redeemSQL(h,r.id)}`,"loyalty-owner-required");
    rejects(asUser(ownerB,redeemSQL(h,r.id,randomUUID(),randomUUID(),memberB)),"loyalty-code-invalid");
    const other=codeCustomer(),otherCode=issue(other);rejects(asUser(owner,redeemSQL(otherCode,r.id)),"loyalty-reward-not-found");
    assert.equal(available(f.p).availableRewardsCount,1);
  });
  await check("loyalty-off rejects earning, campaign conversion requests and redemption without deleting rights",()=>{
    const f=earn(7),h=freshCode(f.p),r=f.rewards[0];
    const off=`update public.venue_module_settings set package='games',loyalty_enabled=false where venue_id='${a}';`;
    for(const action of [redeemSQL(h,r.id),codePurchase(h,randomUUID(),randomUUID(),1,member,"PER_ITEM"),campaignSQL(1)]) {
      rejects(`begin;${off}set local role authenticated;set local request.jwt.claim.sub='${owner}';${action}`,"loyalty-module-disabled");
    }
    assert.equal(rights(f.p).length,1);assert.equal(balance(f.p),2);assert.equal(available(f.p).availableRewardsCount,1);
  });
  await check("owner cannot self-redeem a claimed player account's right",()=>{
    const f=earn(),r=f.rewards[0];sql(`update public.player_accounts set auth_user_id=null,verified_at=null where auth_user_id='${owner}';
      update public.player_accounts set auth_user_id='${owner}',verified_at=now()where id='${f.p}';`);
    const session=sql(`insert into public.player_auth_sessions(player_account_id,token_hash,expires_at)values('${f.p}','${hash()}',now()+interval '1 day')returning id;`);
    rejects(asUser(owner,redeemSQL(freshCode(f.p,session),r.id)),"loyalty-self-redemption-forbidden");
  });
  for(const sameKey of [true,false])await check(`two devices concurrently redeem one right: ${sameKey?"idempotent retry":"second use denied"}`,async()=>{
    const f=earn(),google=randomUUID();sql(`insert into auth.users(id,email,email_confirmed_at)values('${google}','reward-race@example.invalid',now());
      insert into auth.identities(user_id,provider)values('${google}','google');`);
    assert.equal(json(`select public.claim_player_account('${f.p}','${google}');`).id,f.p);
    const next=codeCustomer();assert.equal(json(`select public.claim_player_account('${next}','${google}');`).id,f.p);
    const s1=sql(`insert into public.player_auth_sessions(player_account_id,token_hash,expires_at)values('${f.p}','${hash()}',now()+interval '1 day')returning id;`);
    const s2=sql(`insert into public.player_auth_sessions(player_account_id,token_hash,expires_at)values('${f.p}','${hash()}',now()+interval '1 day')returning id;`);
    const h1=freshCode(f.p,s1),h2=freshCode(next,s2),key=randomUUID(),ref=randomUUID(),reward=f.rewards[0].id;
    const one=new Session(),two=new Session();await one.exec(`${beginOwner()}${redeemSQL(h1,reward,key,ref)}`);
    const pid=await two.exec("select pg_backend_pid();");
    const waiting=two.exec(`${beginOwner(owner2)}${redeemSQL(h2,reward,sameKey?key:randomUUID(),sameKey?ref:randomUUID(),member2)}commit;`);
    const checked=sameKey?waiting.then(v=>assert.equal(JSON.parse(v).duplicate,true))
      :waiting.then(()=>assert.fail("Double redemption"),e=>assert.match(e.message,/loyalty-reward-already-used/));
    await blocked(pid);await one.exec("commit;");await checked;
    assert.equal(sql(`select count(*)from public.loyalty_reward_redemptions where reward_id='${reward}';`),"1");one.close();two.close();
  });
  await check("reward allocation failure rolls back stamps, rights and code consumption",()=>{
    campaign(5);const p=codeCustomer(),h=issue(p);
    rejects(`begin;create function public.fixture_reward_failure()returns trigger language plpgsql as $$begin raise exception 'fixture-reward-failure';end$$;
      create trigger fixture_reward_failure before insert on public.loyalty_rewards for each row execute function public.fixture_reward_failure();
      set local role authenticated;set local request.jwt.claim.sub='${owner}';${codePurchase(h,randomUUID(),randomUUID(),20,member,"PER_ITEM")}`,"fixture-reward-failure");
    assert.equal(balance(p),0);assert.equal(events(p),0);assert.equal(rights(p).length,0);assert.equal(preview(h).ok,true);
  });
  await check("redemption/code-write failure leaves the reward unused and code unconsumed",()=>{
    const f=earn(),h=freshCode(f.p),r=f.rewards[0];
    rejects(`begin;create function public.fixture_redemption_failure()returns trigger language plpgsql as $$begin
      if new.consumed_redemption_id is not null then raise exception 'fixture-redemption-failure';end if;return new;end$$;
      create trigger fixture_redemption_failure before update on public.loyalty_customer_codes for each row execute function public.fixture_redemption_failure();
      set local role authenticated;set local request.jwt.claim.sub='${owner}';${redeemSQL(h,r.id)}`,"fixture-redemption-failure");
    assert.equal(available(f.p).availableRewardsCount,1);assert.equal(preview(h).ok,true);assert.equal(balance(f.p),0);
  });
  await check("campaign update failure rolls back conditions and any allocated rights",()=>{
    campaign(10);const p=codeCustomer();codeAward(issue(p),undefined,undefined,8,member,owner,"PER_ITEM");
    rejects(`begin;create function public.fixture_campaign_failure()returns trigger language plpgsql as $$begin raise exception 'fixture-campaign-failure';end$$;
      create trigger fixture_campaign_failure before insert on public.loyalty_rewards for each row execute function public.fixture_campaign_failure();
      set local role authenticated;set local request.jwt.claim.sub='${owner}';${campaignSQL(5)}`,"fixture-campaign-failure");
    assert.equal(readCard(p).stampGoal,10);assert.equal(balance(p),8);assert.equal(rights(p).length,0);
  });
  for(const changeFirst of [true,false])await check(`concurrent campaign/purchase is linearizable: ${changeFirst?"change":"purchase"} wins`,async()=>{
    campaign(10);const p=codeCustomer();codeAward(issue(p),undefined,undefined,8,member,owner,"PER_ITEM");
    const h=freshCode(p),one=new Session(),two=new Session();
    const purchaseAction=codePurchase(h,randomUUID(),randomUUID(),2,member,"PER_ITEM");
    await one.exec(`${beginOwner()}${changeFirst?campaignSQL(5):purchaseAction}`);
    const pid=await two.exec("select pg_backend_pid();");
    const waiting=two.exec(`${beginOwner()}${changeFirst?purchaseAction:campaignSQL(5)}commit;`);
    await blocked(pid);await one.exec("commit;");await waiting;
    assert.equal(balance(p),0);assert.equal(rights(p).length,changeFirst?2:1);
    assert.ok(rights(p).every(r=>r.stamp_goal===(changeFirst?5:10)));one.close();two.close();
  });
  await check("new financial writes reconcile stamp ledger minus immutable reward allocations",()=>{
    assert.equal(sql(`select count(*)from public.loyalty_accounts a where not exists(
        select 1 from public.loyalty_rewards r where r.loyalty_account_id=a.id and r.source_kind='migration_backfill')
      and a.stamp_balance <> (select coalesce(sum(e.stamp_delta),0)from public.loyalty_stamp_events e where e.loyalty_account_id=a.id)
        -(select coalesce(sum(r.stamp_goal),0)from public.loyalty_rewards r where r.loyalty_account_id=a.id);`),"0");
  });
  await check("new rights/redemptions stay immutable and RLS-scoped; private helpers cannot be called",()=>{
    rejects("update public.loyalty_rewards set stamp_goal=1;","loyalty-audit-immutable");
    rejects("delete from public.loyalty_rewards;","loyalty-audit-immutable");
    assert.equal(sql(asUser(customer,"select count(*)from public.loyalty_rewards;")),"0");
    assert.equal(sql(asUser(owner,`select count(*)from public.loyalty_rewards where venue_id='${b}';`)),"0");
    for(const role of ["anon","authenticated","service_role"]){
      for(const priv of ["INSERT","UPDATE","DELETE"])assert.equal(sql(`select has_table_privilege('${role}','public.loyalty_rewards','${priv}');`),"f");
      assert.equal(sql(`select has_function_privilege('${role}','public.allocate_loyalty_rewards(uuid,integer,text,text,text,uuid,uuid,uuid,uuid)','execute');`),"f");
      assert.equal(sql(`select has_function_privilege('${role}','public.award_loyalty_purchase_stamp_base_internal(uuid,uuid,uuid,text,integer)','execute');`),"f");
    }
    const p=codeCustomer();assert.equal(available(p).availableRewardsCount,0);
    rejects(asUser(customer,`select public.read_guest_loyalty_rewards('${p}',null);`),"permission denied");
  });
  await check("cashier redemption returns authoritative remaining rights and balance without reopening a used code",()=>{
    const f=earn(12,5),h=freshCode(f.p),r=f.rewards[0],key=randomUUID(),ref=randomUUID();
    const before=preview(h);assert.equal(before.availableRewardsCount,2);assert.equal(before.balance,2);
    const result=redeem(h,r.id,key,ref),c=result.customer;
    assert.equal(c.balance,2);assert.equal(c.availableRewardsCount,1);assert.equal(c.stampGoal,5);
    assert.equal(c.availableRewards.length,1);assert.notEqual(c.availableRewards[0].rewardId,r.id);
    assert.equal(c.availableRewards[0].rewardDescription,"Fixture gift");assert.ok(Date.parse(c.expiresAt));
    assert.equal(c.player_account_id,undefined);assert.equal(c.venue_id,undefined);
    rejects(asUser(owner,`select public.preview_loyalty_customer_code('${member}','${h}');`),"loyalty-code-used");
    const retry=redeem(h,r.id,key,ref);assert.equal(retry.duplicate,true);assert.equal(retry.redemptionId,result.redemptionId);
    assert.deepEqual(retry.customer,c);assert.equal(rights(f.p).length,2);assert.equal(available(f.p).availableRewardsCount,1);
  });
  await check("missing campaign during receipt refresh rolls redemption and code consumption back",()=>{
    const f=earn(),h=freshCode(f.p),r=f.rewards[0];
    rejects(`begin;delete from public.venue_loyalty_settings where venue_id='${a}';
      set local role authenticated;set local request.jwt.claim.sub='${owner}';${redeemSQL(h,r.id)}`,"loyalty-settings-unavailable");
    assert.equal(available(f.p).availableRewardsCount,1);assert.equal(preview(h).ok,true);
    assert.equal(sql(`select count(*)from public.loyalty_reward_redemptions where reward_id='${r.id}';`),"0");
  });
  await check("cashier wrapper keeps private base revoked and uses a fixed search_path",()=>{
    for(const role of ["anon","authenticated","service_role"])assert.equal(sql(`select has_function_privilege('${role}',
      'public.redeem_loyalty_reward_with_code_base_internal(uuid,text,uuid,uuid,text)','execute');`),"f");
    const f=json("select json_build_object('definer',prosecdef,'config',proconfig)from pg_proc where oid='public.redeem_loyalty_reward_with_code(uuid,text,uuid,uuid,text)'::regprocedure;");
    assert.equal(f.definer,true);assert.ok(f.config.includes('search_path=""'));
  });

  sql(fs.readFileSync(new URL("20261129120000_v2_loyalty_short_codes_rewards.sql", dir),"utf8"));
  let shortFixture;
  await check("short codes: retained balances/rewards project atomically into customer card and cashier",()=>{
    const f=earn(6,3);shortFixture=f;
    assert.equal(f.receipt.customer.balance,0);assert.equal(f.receipt.customer.availableRewardsCount,2);
    const card=json(`begin;set local role service_role;select public.read_guest_loyalty_card('${f.p}');commit;`);
    assert.equal(card.availableRewardsCount,2);assert.equal(card.availableRewards.length,2);
  });
  await check("short codes: active collision rejected, consumed digits reusable, exact older receipt still recovers",()=>{
    const f=shortFixture,q=codeCustomer();issue(q,null,f.stampCode);
    const other=codeCustomer();rejects(`begin;set local role service_role;select public.issue_loyalty_customer_code('${other}','loyalty_a','${f.stampCode}');commit;`,"loyalty-code-collision");
    assert.equal(codeAward(f.stampCode,f.key,f.ref,6,member,owner,"PER_ITEM").duplicate,true);
    assert.equal(balance(q),0);assert.equal(rights(f.p).length,2);
    const r=codeAward(f.stampCode,randomUUID(),randomUUID(),1,member,owner,"PER_ITEM");assert.equal(r.ok,true);assert.equal(balance(q),1);
    assert.equal(codeAward(f.stampCode,randomUUID(),randomUUID(),1,member,owner,"PER_ITEM").reason,"loyalty-code-used");
  });
  await check("short codes: expired code rejects without awarding or deleting ledger",()=>{
    const p=codeCustomer(),h=issue(p);
    sql(`update public.loyalty_customer_codes set created_at=now()-interval '4 minutes',expires_at=now()-interval '1 minute' where code_hash='${h}';`);
    const r=codeAward(h,randomUUID(),randomUUID(),1,member,owner,"PER_ITEM");assert.equal(r.ok,false);assert.equal(balance(p),0);
  });
  await check("short codes: rate-limit persists through failed calls, is owner-scoped and cannot be bypassed via old public functions",()=>{
    let result;
    for(let n=0;n<31;n++)result=json(asUser(owner,`select public.preview_loyalty_customer_code('${member}','${hash()}');`));
    assert.equal(result.reason,"loyalty-code-attempt-limit");
    const row=json(asUser(owner2,`select public.preview_loyalty_customer_code('${member2}','${hash()}');`));assert.equal(row.reason,"loyalty-code-invalid");
    for(const fn of ["preview_loyalty_customer_code_limited_internal(uuid,text)","award_loyalty_stamp_with_code_limited_internal(uuid,text,uuid,text,integer,text)","redeem_loyalty_reward_with_code_limited_internal(uuid,text,uuid,uuid,text)"]){
      assert.equal(sql(`select has_function_privilege('authenticated','public.${fn}','execute');`),"f");
    }
  });
  console.log(JSON.stringify({ suite: "isolated PostgreSQL loyalty ledger, codes, balance and rewards", testsPassed: passed, remoteConnections: 0 }));
} catch (error) {
  console.error(error.message); process.exitCode = 1;
} finally {
  for (const session of sessions) session.close();
  if (running) {
    const status = spawnSync(executable("pg_ctl"), ["-D", dataDir, "status"], { env, stdio: "ignore", windowsHide: true, timeout: 10000 });
    if (status.status === 0) binary("pg_ctl", ["-D", dataDir, "-m", "immediate", "-w", "stop"]);
  }
  const resolved = path.resolve(root);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith("arada-loyalty-pg-"));
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
