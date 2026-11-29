// Disposable PostgreSQL fixture only; never reads .env or remote credentials.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { buildSeedSQL } from "../scripts/seed-dev-loyalty.mjs";

const bin = "C:/Program Files/PostgreSQL/17/bin";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-dev-seed-pg-"));
const data = path.join(root, "data");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PG|SUPABASE|DATABASE_URL)/i.test(k)));
const password = randomBytes(32).toString("base64url");
const listener = net.createServer();
await new Promise((ok, bad) => { listener.once("error", bad); listener.listen(0, "127.0.0.1", ok); });
const port = listener.address().port;
await new Promise((ok) => listener.close(ok));
Object.assign(env, { PGHOST: "127.0.0.1", PGPORT: String(port), PGUSER: "postgres", PGDATABASE: "postgres", PGPASSWORD: password, PGSSLMODE: "disable" });
const args = ["-X", "-q", "-A", "-t", "--no-password", "-v", "ON_ERROR_STOP=1"];
function binary(name, parameters, input) {
  const p = spawnSync(path.join(bin, `${name}.exe`), parameters, { env, input, encoding: "utf8", windowsHide: true,
    timeout: 30000, ...(name === "pg_ctl" ? { stdio: "ignore" } : {}) });
  if (p.status !== 0 || p.error) throw Error(`${name} failed: ${p.stderr ?? p.error?.code ?? "unknown"}`);
  return p.stdout?.trim() ?? "";
}
const sql = (text) => binary("psql", args, text);
const migration = (name) => sql(fs.readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8"));
const owner = randomUUID(), stranger = randomUUID();
const count = () => sql("select count(*) from public.venues where slug='test_sadakat_dev';");
let running = false, passed = 0;
const check = (label, run) => { run(); passed++; console.log(`PASS ${label}`); };
try {
  const passfile = path.join(root, "init-password.txt");
  fs.writeFileSync(passfile, password);
  binary("initdb", ["-D", data, "-U", "postgres", "-A", "scram-sha-256", `--pwfile=${passfile}`, "--no-locale", "-E", "UTF8"]);
  fs.unlinkSync(passfile);
  running = true;
  binary("pg_ctl", ["-D", data, "-l", path.join(root, "postgres.log"), "-o", `-h 127.0.0.1 -p ${port} -F -c log_statement=none -c log_min_error_statement=panic`, "-w", "start"]);
  sql(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;create table auth.users(id uuid primary key,email_confirmed_at timestamptz,deleted_at timestamptz,banned_until timestamptz);
    create function auth.uid() returns uuid language sql as 'select null::uuid';`);
  migration("20261003141149_v2_core.sql");
  migration("20261004120000_v2_guest_table_sessions.sql");
  migration("20261124120000_v2_venue_module_entitlements.sql");
  migration("20261124150000_v2_venue_loyalty_card_settings.sql");
  sql(`alter table public.venue_loyalty_settings add column campaign_model text not null default 'PER_PURCHASE' check(campaign_model in ('PER_ITEM','PER_PURCHASE'));
    insert into auth.users values('${owner}',now(),null,null),('${stranger}',now(),null,null);
    insert into public.venues(name,slug,latitude,longitude,verification_max_accuracy_m)values('Original fixture','arada_cadde54',40,29,150);
    insert into public.venue_members(venue_id,user_id,role)select id,'${owner}','owner' from public.venues;`);
  const original = sql("select md5(row_to_json(v)::text) from public.venues v where slug='arada_cadde54';");
  check("unrelated verified identity cannot be chosen as owner; no partial records", () => {
    assert.throws(() => sql(buildSeedSQL(stranger, { apply: true })), /SEED_SOURCE_OWNER_MEMBERSHIP_REQUIRED/);
    assert.equal(count(), "0");
  });
  check("unverified identity rejected", () => {
    sql(`update auth.users set email_confirmed_at=null where id='${owner}';`);
    assert.throws(() => sql(buildSeedSQL(owner, { apply: true })), /SEED_VERIFIED_OWNER_REQUIRED/);
    assert.equal(count(), "0");
    sql(`update auth.users set email_confirmed_at=now() where id='${owner}';`);
  });
  check("dry run rolls back venue, membership, trigger and campaign", () => {
    sql(buildSeedSQL(owner)); assert.equal(count(), "0");
    assert.equal(sql("select count(*) from public.venue_module_settings;"), "1");
  });
  check("application creates one TEST venue with required campaign and DB-generated token", () => {
    sql(buildSeedSQL(owner, { apply: true })); assert.equal(count(), "1");
    assert.equal(sql("select stamp_goal||':'||campaign_model from public.venue_loyalty_settings;"), "3:PER_ITEM");
    assert.equal(sql("select count(*) from public.venue_tables where public_token is not null;"), "1");
  });
  const snapshot = sql("select md5(string_agg(row_to_json(x)::text,'' order by id)) from public.venue_tables x;");
  check("repeat preserves table/token and does not duplicate owner or campaign", () => {
    sql(buildSeedSQL(owner, { apply: true }));
    assert.equal(sql("select md5(string_agg(row_to_json(x)::text,'' order by id)) from public.venue_tables x;"), snapshot);
    assert.equal(sql("select count(*) from public.venue_members;"), "2");
    assert.equal(sql("select count(*) from public.venue_loyalty_settings;"), "1");
  });
  check("campaign collision rolls back earlier preference changes", () => {
    sql("update public.venue_loyalty_settings set stamp_goal=4;update public.venue_module_settings set loyalty_enabled=false where venue_id=(select id from public.venues where slug='test_sadakat_dev');");
    assert.throws(() => sql(buildSeedSQL(owner, { apply: true })), /SEED_CAMPAIGN_COLLISION/);
    assert.equal(sql("select loyalty_enabled from public.venue_module_settings where venue_id=(select id from public.venues where slug='test_sadakat_dev');"), "f");
    sql("update public.venue_loyalty_settings set stamp_goal=3;");
  });
  await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
    const child = spawn(path.join(bin, "psql.exe"), args, { env, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    child.once("error", reject);child.once("exit", (code) => code === 0 ? resolve() : reject(Error("Concurrent seed failed")));
    child.stdin.end(buildSeedSQL(owner, { apply: true }));
  })));
  check("concurrent repeats serialize and protect existing venue", () => {
    assert.equal(count(), "1"); assert.equal(sql("select count(*) from public.venue_tables;"), "1");
    assert.equal(sql("select md5(row_to_json(v)::text) from public.venues v where slug='arada_cadde54';"), original);
    assert.equal(sql("select count(*) from public.guest_venue_verifications;"), "0");
    assert.equal(sql("select count(*) from public.guest_sessions;"), "0");
  });
  console.log(JSON.stringify({ isolatedPostgres: true, passed, remoteConnections: 0 }));
} finally {
  if (running) binary("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
  const resolved = path.resolve(root);
  assert.ok(path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith("arada-dev-seed-pg-"));
  fs.rmSync(resolved, { recursive: true, force: true });
}
