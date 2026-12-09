// Real RLS/RPC tests in a disposable loopback cluster. Synthetic fixtures only.
// Never reads .env, Supabase backups or any remote database credentials.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
const bin = "C:/Program Files/PostgreSQL/17/bin", root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-football-identity-pg-"));
const data = path.join(root, "data"), password = randomBytes(32).toString("base64url");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PG|SUPABASE|DATABASE_URL|HEADFOOTBALL)/i.test(k)));
const listener = net.createServer(); await new Promise(ok => listener.listen(0, "127.0.0.1", ok));
Object.assign(env, { PGHOST: "127.0.0.1", PGPORT: String(listener.address().port), PGUSER: "football_test", PGDATABASE: "postgres", PGPASSWORD: password, PGSSLMODE: "disable" });
await new Promise(ok => listener.close(ok));
function binary(name, args, input) { const r = spawnSync(path.join(bin, name + ".exe"), args, { env, input, encoding: "utf8", windowsHide: true, timeout: 30000, ...(name === "pg_ctl" ? { stdio: "ignore" } : {}) }); if (r.error || r.status) throw Error(name + ": " + (r.stderr ?? r.error?.message)); return r.stdout?.trim(); }
const sql = q => binary("psql", ["-X", "-q", "-A", "-t", "--no-password", "-v", "ON_ERROR_STOP=1"], q);
const json = q => JSON.parse(sql(q));
const lit = s => "'" + String(s).replaceAll("'", "''") + "'";
const migration = n => fs.readFileSync(new URL("../supabase/migrations/" + n, import.meta.url), "utf8");
const ids = Array.from({ length: 14 }, () => randomUUID());
const [v1,v2,t1,t2,t3,g1,g2,g3,g4,s1,s2,s3,s4] = ids;
const command = (g,s,a,room=null,code=null,name="Test oyuncu") => json(`begin;set local role service_role;select public.headfootball_room_command('${g}','${s}',${lit(a)},${room ? lit(room) : "null"},${code ? lit(code) : "null"},${lit(name)});commit;`);
const claims = (room,g,s,side,extra={}) => ({ role:"anon", sub:g, exp:Math.floor(Date.now()/1000)+45, hf_scope:"headfootball-v1",hf_venue:v1,hf_room:room.id,hf_epoch:room.epoch,hf_side:side,hf_session:s,...extra });
const topic = (room,suffix) => `hf:${room.id}:${room.epoch}:${suffix}`;
function authorized(j,tp,write=false) { return sql(`begin;set local role anon;set local request.jwt.claims=${lit(JSON.stringify(j))};select public.headfootball_channel_allowed(${lit(tp)},${write});rollback;`)==="t"; }
function publish(j,tp) { return sql(`begin;set local role anon;set local request.jwt.claims=${lit(JSON.stringify(j))};set local realtime.topic=${lit(tp)};insert into realtime.messages(extension,topic) values('broadcast',${lit(tp)});rollback;`); }
let running=false, passed=0;
function check(name,fn){fn();passed++;console.log("PASS "+name);}
try {
 const pw=path.join(root,"password.private");fs.writeFileSync(pw,password);
 binary("initdb",["-D",data,"-U","football_test","--pwfile="+pw,"--auth-host=scram-sha-256","--auth-local=scram-sha-256","--encoding=UTF8","--no-locale"]);
 binary("pg_ctl",["-D",data,"-l",path.join(root,"server.log"),"-o",`-h 127.0.0.1 -p ${env.PGPORT}`,"-w","start"]);running=true;
 sql(`create role anon;create role authenticated;create role service_role bypassrls;
 create schema auth;create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
 create function auth.jwt() returns jsonb language sql stable as $$select nullif(current_setting('request.jwt.claims',true),'')::jsonb$$;
 create schema realtime;create function realtime.topic() returns text language sql stable as $$select current_setting('realtime.topic',true)$$;
 create table realtime.messages(extension text,topic text);alter table realtime.messages enable row level security;
 grant usage on schema public,auth,realtime to anon,authenticated,service_role;
 create table auth.users(id uuid primary key);`);
 sql(migration("20261003141149_v2_core.sql"));sql(migration("20261124120000_v2_venue_module_entitlements.sql"));sql(migration("20261209120000_v2_headfootball_preference.sql"));
 sql(`create table public.guest_sessions(id uuid primary key);
 create table public.guest_table_sessions(id uuid primary key,guest_id uuid references public.guest_sessions(id),venue_table_id uuid references public.venue_tables(id),status text,last_seen_at timestamptz);
 create table public.guest_venue_verifications(guest_id uuid,venue_id uuid,expires_at timestamptz);
 create table public.player_accounts(id uuid primary key,display_name text);
 create table public.player_account_guests(guest_id uuid,player_account_id uuid references public.player_accounts(id));
 insert into public.venues(id,name,slug) values('${v1}','Fixture A','fixture_a'),('${v2}','Fixture B','fixture_b');
 insert into public.venue_tables(id,venue_id,name) values('${t1}','${v1}','A1'),('${t2}','${v1}','A2'),('${t3}','${v2}','B1');
 insert into public.guest_sessions values('${g1}'),('${g2}'),('${g3}'),('${g4}');
 insert into public.guest_table_sessions values('${s1}','${g1}','${t1}','active',now()),('${s2}','${g2}','${t2}','active',now()),('${s3}','${g3}','${t3}','active',now()),('${s4}','${g4}','${t1}','active',now());
 insert into public.guest_venue_verifications values('${g1}','${v1}',now()+interval '30 minutes'),('${g2}','${v1}',now()+interval '30 minutes'),('${g3}','${v2}',now()+interval '30 minutes'),('${g4}','${v1}',now()+interval '30 minutes');`);
 sql(migration("20261209130000_v2_headfootball_realtime_identity.sql"));
 let room;
 check("verified guests at different tables can create/join one venue room",()=>{
  room=command(g1,s1,"create").room;assert.equal(room.side,0);assert.equal(room.players.length,1);
  const joined=command(g2,s2,"join",null,room.code).room;assert.equal(joined.id,room.id);assert.equal(joined.side,1);assert.equal(joined.players.length,2);
 });
 check("nonmember, cross venue and third guest denied",()=>{
  assert.equal(command(g4,s4,"ticket",room.id).error,"football-not-member");
  assert.equal(command(g3,s3,"join",null,room.code).error,"football-room-not-found");
  assert.equal(command(g4,s4,"join",null,room.code).error,"football-room-full");
 });
 check("host and peer may read; each may write only their controls; only host writes state",()=>{
  const host=claims(room,g1,s1,0),peer=claims(room,g2,s2,1);
  for(const j of [host,peer])for(const suffix of ["state","input0","input1"])assert.equal(authorized(j,topic(room,suffix)),true);
  publish(host,topic(room,"state"));publish(host,topic(room,"input0"));publish(peer,topic(room,"input1"));
  assert.throws(()=>publish(peer,topic(room,"state")),/row-level security/);
  assert.throws(()=>publish(host,topic(room,"input1")),/row-level security/);
  assert.throws(()=>publish(peer,topic(room,"input0")),/row-level security/);
 });
 check("forged side/session/tenant, outsider, expired or non-transport JWT claims rejected",()=>{
  for(const extra of [{hf_side:0},{hf_session:s1},{hf_venue:v2},{sub:g4},{exp:1},{hf_scope:"other"},{role:"authenticated"}])assert.equal(authorized(claims(room,g2,s2,1,extra),topic(room,"state")),false);
  assert.equal(authorized({},topic(room,"state")),false);
 });
 check("missing/stale QR session, lost verification and disabled games deny ticket/channel",()=>{
  sql(`update public.guest_table_sessions set last_seen_at=now()-interval '3 minutes' where id='${s2}'`);
  assert.throws(()=>command(g2,s2,"ticket",room.id),/football-verification-required/);assert.equal(authorized(claims(room,g2,s2,1),topic(room,"state")),false);
  sql(`update public.guest_table_sessions set last_seen_at=now() where id='${s2}';update public.guest_venue_verifications set expires_at=now()-interval '1 second' where guest_id='${g2}';`);
  assert.throws(()=>command(g2,s2,"ticket",room.id),/football-verification-required/);
  sql(`update public.guest_venue_verifications set expires_at=now()+interval '30 minutes' where guest_id='${g2}';update public.venue_module_settings set headfootball_enabled=false where venue_id='${v1}';`);
  assert.equal(authorized(claims(room,g1,s1,0),topic(room,"state")),false);
  sql(`update public.venue_module_settings set headfootball_enabled=true,package='loyalty' where venue_id='${v1}';`);
  assert.throws(()=>command(g1,s1,"ticket",room.id),/football-verification-required/);
  sql(`update public.venue_module_settings set package='games' where venue_id='${v1}';`);
 });
 check("ready/start is host-only; round epoch rotates and old ticket topics fail",()=>{
  const old=room;assert.equal(command(g1,s1,"start",room.id).error,"football-players-not-ready");
  command(g1,s1,"ready",room.id);command(g2,s2,"ready",room.id);assert.equal(command(g2,s2,"start",room.id).error,"football-host-required");
  room=command(g1,s1,"start",room.id).room;assert.equal(room.status,"playing");assert.notEqual(room.epoch,old.epoch);
  assert.equal(authorized(claims(old,g1,s1,0),topic(old,"state")),false);
 });
 check("reconnect rotates channel epoch; previous transport loses authorization",()=>{
  const old=room;room=command(g2,s2,"connect",room.id).room;assert.notEqual(room.epoch,old.epoch);
  assert.equal(authorized(claims(old,g1,s1,0),topic(old,"state")),false);assert.equal(authorized(claims(room,g1,s1,0),topic(room,"state")),true);
 });
 check("host checkpoint replay/rate limits and two-sided rematch preserve round isolation",()=>{
  const save=(g,s,action,seq,round=room.round)=>json(`begin;set local role service_role;select public.headfootball_room_command('${g}','${s}',${lit(action)},'${room.id}',null,null,${lit(JSON.stringify({round,seq,match:{phase:action==='finish'?'finished':'playing'}}))}::jsonb);commit;`);
  assert.equal(save(g2,s2,"checkpoint",1).error,"football-host-required");
  assert.equal(save(g1,s1,"checkpoint",1).room.checkpoint.seq,1);
  assert.equal(save(g1,s1,"checkpoint",1).duplicate,true);
  assert.equal(save(g1,s1,"checkpoint",2).error,"football-rate-limited");
  assert.equal(save(g1,s1,"checkpoint",3,room.round+1).error,"football-state-conflict");
  const old=room;room=save(g1,s1,"finish",3).room;assert.equal(room.status,"finished");
  assert.equal(command(g1,s1,"rematch",room.id).room.status,"finished");
  room=command(g2,s2,"rematch",room.id).room;assert.equal(room.status,"playing");assert.equal(room.round,old.round+1);assert.notEqual(room.epoch,old.epoch);
  assert.equal(authorized(claims(old,g1,s1,0),topic(old,"state")),false);
 });
 check("anon and authenticated cannot call control RPC or read/modify room tables",()=>{
  for(const role of ["anon","authenticated"]) {
   assert.throws(()=>sql(`begin;set local role ${role};select * from public.headfootball_members;`),/permission denied/);
   assert.throws(()=>sql(`begin;set local role ${role};select public.headfootball_room_command('${g1}','${s1}','ticket','${room.id}');`),/permission denied/);
  }
 });
 check("connection attempt limit persists across denied code guesses",()=>{
  for(let n=0;n<20;n++)command(g4,s4,"join",null,"000000");
  assert.equal(command(g4,s4,"join",null,"000000").error,"football-rate-limited");
 });
 check("leave revokes membership topics and closes live match",()=>{
  const left=command(g1,s1,"leave",room.id).room;assert.equal(left.status,"closed");assert.equal(authorized(claims(room,g1,s1,0),topic(room,"state")),false);
 });
 console.log(JSON.stringify({passed,target:"isolated-local-postgresql",physicalGpsTest:false,remoteAccess:false}));
} finally {if(running)binary("pg_ctl",["-D",data,"-m","fast","-w","stop"]);}
