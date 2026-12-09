// Disposable SCRAM-protected loopback PostgreSQL. No .env or remote DB access.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
const bin = "C:/Program Files/PostgreSQL/17/bin";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-football-pg-"));
const data = path.join(root, "data"), password = randomBytes(32).toString("base64url");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PG|SUPABASE|DATABASE_URL)/i.test(k)));
const port = net.createServer(); await new Promise(ok => port.listen(0, "127.0.0.1", ok));
Object.assign(env, { PGHOST: "127.0.0.1", PGPORT: String(port.address().port), PGUSER: "football_test", PGDATABASE: "postgres", PGPASSWORD: password, PGSSLMODE: "disable" });
await new Promise(ok => port.close(ok));
function run(name, args, input) {
  const r = spawnSync(path.join(bin, name + ".exe"), args, { env, input, encoding: "utf8", windowsHide: true, timeout: 30000, ...(name === "pg_ctl" ? { stdio: "ignore" } : {}) });
  if (r.error || r.status) throw Error(`${name}: ${r.stderr ?? r.error?.message}`); return r.stdout?.trim();
}
const sql = q => run("psql", ["-X", "-q", "-A", "-t", "--no-password", "-v", "ON_ERROR_STOP=1"], q);
const migration = name => fs.readFileSync(new URL("../supabase/migrations/" + name, import.meta.url), "utf8");
const owner = randomUUID(), stranger = randomUUID(), staff = randomUUID(), a = randomUUID(), b = randomUUID();
const asUser = (u, q) => `begin;set local role authenticated;set local request.jwt.claim.sub='${u}';${q}commit;`;
let running = false, checks = 0;
function check(name, fn) { fn(); checks++; console.log("PASS " + name); }
try {
  const pw = path.join(root, "password.private"); fs.writeFileSync(pw, password);
  run("initdb", ["-D", data, "-U", "football_test", "--pwfile=" + pw, "--auth-host=scram-sha-256", "--auth-local=scram-sha-256", "--encoding=UTF8", "--no-locale"]);
  run("pg_ctl", ["-D", data, "-l", path.join(root, "server.log"), "-o", `-h 127.0.0.1 -p ${env.PGPORT}`, "-w", "start"]); running = true;
  sql(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;grant usage on schema public,auth to anon,authenticated,service_role;`);
  sql(migration("20261003141149_v2_core.sql"));
  sql(`insert into auth.users values('${owner}'),('${stranger}'),('${staff}');insert into public.venues(id,name,slug) values('${a}','Fixture A','fixture_a'),('${b}','Fixture B','fixture_b');insert into public.venue_members(venue_id,user_id,role) values('${a}','${owner}','owner'),('${b}','${stranger}','owner'),('${a}','${staff}','staff');`);
  sql(migration("20261124120000_v2_venue_module_entitlements.sql"));
  sql(migration("20261209120000_v2_headfootball_preference.sql"));
  check("new preference defaults enabled; existing package and loyalty unchanged", () => { assert.equal(sql(`select count(*) from public.venue_module_settings where headfootball_enabled and package='games' and not loyalty_enabled`), "2"); });
  check("own games owner may disable/re-enable only the new preference", () => {
    sql(asUser(owner, `update public.venue_module_settings set headfootball_enabled=false where venue_id='${a}';`)); assert.equal(sql(`select headfootball_enabled from public.venue_module_settings where venue_id='${a}'`), "f");
    sql(asUser(owner, `update public.venue_module_settings set headfootball_enabled=true where venue_id='${a}';`));
  });
  check("cross-tenant owner and staff cannot update", () => {
    sql(asUser(stranger, `update public.venue_module_settings set headfootball_enabled=false where venue_id='${a}';`));
    sql(asUser(staff, `update public.venue_module_settings set headfootball_enabled=false where venue_id='${a}';`));
    assert.equal(sql(`select headfootball_enabled from public.venue_module_settings where venue_id='${a}'`), "t");
  });
  check("anon has no read/write; owner has no package upgrade grant", () => {
    assert.throws(() => sql("begin;set local role anon;select headfootball_enabled from public.venue_module_settings;"), /permission denied/);
    assert.throws(() => sql(asUser(owner, `update public.venue_module_settings set package='loyalty' where venue_id='${a}';`)), /permission denied/);
  });
  check("loyalty-only and inactive venues cannot toggle game access", () => {
    sql(`update public.venue_module_settings set package='loyalty' where venue_id='${a}';`);
    sql(asUser(owner, `update public.venue_module_settings set headfootball_enabled=false where venue_id='${a}';`));
    assert.equal(sql(`select headfootball_enabled from public.venue_module_settings where venue_id='${a}'`), "t");
    sql(`update public.venue_module_settings set package='games' where venue_id='${a}';update public.venues set is_active=false where id='${a}';`);
    sql(asUser(owner, `update public.venue_module_settings set headfootball_enabled=false where venue_id='${a}';`));
    assert.equal(sql(`select headfootball_enabled from public.venue_module_settings where venue_id='${a}'`), "t");
  });
  console.log(JSON.stringify({ checks, target: "isolated-local-postgresql", remoteAccess: false }));
} finally { if (running) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]); }
