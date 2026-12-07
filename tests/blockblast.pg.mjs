// Real SQL tests on a new SCRAM-protected, loopback-only disposable cluster.
// Never loads .env, a Supabase backup, or a remote connection. Fixture data only.
// Run: node tests/weekly-prizes.pg.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomUUID, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const bin = "C:/Program Files/PostgreSQL/17/bin";
const executable = (name) => path.join(bin, `${name}.exe`);
for (const name of ["initdb", "pg_ctl", "psql"]) assert.ok(fs.existsSync(executable(name)), `Missing ${name}`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-blast-pg-"));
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


const seq="ARRAY["+Array(1203).fill(10).join(",")+"]";
const history=[{slot:0,row:0,col:0},{slot:1,row:0,col:3},{slot:2,row:3,col:0},{slot:0,row:3,col:3}];
const service=q=>"begin;set local role service_role;"+q+"commit;";
let venue,otherVenue,table,otherTable,oldResult,oldFingerprint;
function guest(v=venue,verified=true){const g=randomUUID();sql("insert into public.guest_sessions(id)values('"+g+"');");const t=v===venue?table:otherTable;
 const s=sql("insert into public.guest_table_sessions(guest_id,venue_table_id)values('"+g+"','"+t+"')returning id;");
 const account=sql("select player_account_id from public.player_account_guests where guest_id='"+g+"';");
 // Isolated fixture only: an already verified guest with 30 seconds of play.
 // These rows are never written to DEV and are not physical browser evidence.
 if(verified)sql("insert into public.guest_venue_verifications(guest_id,venue_id,verification_method,expires_at)values('"+g+"','"+v+"','geolocation',now()+interval '30 minutes');"+
  "insert into public.guest_play_sessions(guest_id,venue_id,guest_table_session_id,player_account_id,elapsed_seconds,last_heartbeat_at)values('"+g+"','"+v+"','"+s+"','"+account+"',30,now());");
 return{g,s,account};}
const start=(x,key=randomUUID())=>json(service("select public.start_blockblast_attempt('"+x.g+"','"+x.s+"','"+key+"',"+seq+");"));
const age=a=>sql("update public.blockblast_attempts set started_at=now()-interval '61 seconds' where id='"+a.id+"';");
const completeSQL=(x,a,revision=0,moves=history,score=360,finish=true)=>
 "select public.advance_blockblast_attempt('"+x.g+"','"+x.s+"','"+a.id+"',"+revision+","+quote(JSON.stringify(moves))+"::jsonb,"+score+","+finish+");";
const complete=(x,a)=>json(service(completeSQL(x,a)));
const results=g=>Number(sql("select count(*)from public.game_results where guest_id='"+g+"';"));
try{
 const passfile=path.join(root,"pw");fs.writeFileSync(passfile,password);
 binary("initdb",["-D",dataDir,"-A","scram-sha-256","-U","loyalty_test","--pwfile="+passfile,"--no-locale","-E","UTF8"]);fs.unlinkSync(passfile);
 running=true;binary("pg_ctl",["-D",dataDir,"-l",path.join(root,"postgres.log"),"-o","-h 127.0.0.1 -p "+env.PGPORT+" -F -c log_statement=none -c log_min_error_statement=panic","-w","start"]);
 sql("create role anon;create role authenticated;create role service_role bypassrls;create schema auth;"+
 "create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,phone text,phone_confirmed_at timestamptz);"+
 "create table auth.identities(user_id uuid references auth.users(id),provider text);"+
 "create function auth.uid()returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;grant usage on schema public,auth to anon,authenticated,service_role;");
 const dir=new URL("../supabase/migrations/",import.meta.url);
 const files=fs.readdirSync(dir).filter(f=>f.endsWith(".sql")&&f<"20261207120000").sort();
 for(const file of files){sql(fs.readFileSync(new URL(file,dir),"utf8"));if(file.startsWith("20261003141149"))sql("insert into public.venues(name,slug)values('Fixture','arada_cadde54');");}
 venue=sql("insert into public.venues(name,slug)values('TEST blast A','blast_a')returning id;");
 otherVenue=sql("insert into public.venues(name,slug)values('TEST blast B','blast_b')returning id;");
 table=sql("insert into public.venue_tables(venue_id,name)values('"+venue+"','TEST 1')returning id;");
 otherTable=sql("insert into public.venue_tables(venue_id,name)values('"+otherVenue+"','TEST B')returning id;");
 const legacy=guest();
 oldResult=sql("insert into public.game_results(venue_id,guest_id,guest_table_session_id,game_key,raw_score,nickname,submission_key,week_start,eligible_for_league)values('"+venue+"','"+legacy.g+"','"+legacy.s+"','blockblast',99999,'Fixture','"+randomUUID()+"',date_trunc('week',timezone('Europe/Istanbul',now()))::date,true)returning id;");
 oldFingerprint=sql("select row(trust_level,reward_eligible,eligible_for_league,raw_score)::text from public.game_results where id='"+oldResult+"';");
 sql(fs.readFileSync(new URL("20261207120000_v2_blockblast_verified_attempts.sql",dir),"utf8"));
 await check("follow-up migration compiles over all 33 prior V2 migrations",()=>assert.equal(files.length,33));
 await check("future Block Blast config trusted, historical raw score remains untrusted and excluded",()=>{
 assert.equal(sql("select row(trust_level,reward_eligible,eligible_for_league,raw_score)::text from public.game_results where id='"+oldResult+"';"),oldFingerprint);
 assert.equal(sql("select trust_level from public.leaderboard_game_configs where game_key='blockblast';"),"server_authoritative");
 assert.equal(sql("select count(*)from public.calculate_weekly_league('"+venue+"',date_trunc('week',timezone('Europe/Istanbul',now()))::date);"),"0");
 });
 await check("same request key resumes the same server attempt; fresh seed fishing is rate limited",()=>{
 const x=guest(),k=randomUUID(),a=start(x,k),b=start(x,k);assert.equal(a.id,b.id);assert.equal(a.pieces.length,1203);assert.equal(a.issued_count,30);
 rejects(service("select public.start_blockblast_attempt('"+x.g+"','"+x.s+"','"+randomUUID()+"',"+seq+");"),"blast-start-cooldown");
 });
 await check("valid completion records trusted score + capped XP atomically and joins the weekly league",()=>{
 const x=guest(),a=start(x);age(a);const r=complete(x,a);
 assert.equal(r.receipt.accepted,true);assert.equal(r.receipt.rawScore,360);assert.equal(r.receipt.xp.granted,7);assert.equal(r.receipt.eligibleForLeague,true);
 const result=json("select json_build_object('account',player_account_id,'venue',venue_id,'trust',trust_level,'reward',reward_eligible,'score',raw_score)from public.game_results where blockblast_attempt_id='"+a.id+"';");
 assert.equal(result.account,x.account);assert.equal(result.venue,venue);assert.equal(result.trust,"server_authoritative");assert.equal(result.reward,true);assert.equal(result.score,360);
 assert.equal(sql("select contributing_games from public.calculate_weekly_league('"+venue+"',date_trunc('week',timezone('Europe/Istanbul',now()))::date)where player_key='"+x.account+"';"),"1");
 assert.equal(complete(x,a).receipt.duplicate,true);assert.equal(results(x.g),1);
 assert.equal(sql("select count(*)from public.guest_xp_events where guest_id='"+x.g+"';"),"1");
 });
 await check("generic raw-score and XP routes cannot produce a trusted Block Blast result or earnings",()=>{
 const x=guest();
 const raw=json(service("select public.submit_game_result('"+x.g+"','blockblast',999999,'','Fake',null,'"+randomUUID()+"','"+x.s+"');"));
 assert.equal(raw.reason,"server_authoritative_submission_required");
 rejects(service("select public.award_guest_xp('"+x.g+"','blockblast',999999,'"+x.s+"');"),"server_authoritative_submission_required");assert.equal(results(x.g),0);
 rejects("insert into public.game_results(venue_id,guest_id,guest_table_session_id,game_key,raw_score,nickname,submission_key,week_start,eligible_for_league)values('"+venue+"','"+x.g+"','"+x.s+"','blockblast',99999,'Fake','"+randomUUID()+"',date_trunc('week',timezone('Europe/Istanbul',now()))::date,true);","server_authoritative_submission_required");
 });
 await check("30 seconds of eligible play remains required for XP",()=>{
 const x=guest(),a=start(x);age(a);sql("delete from public.guest_play_sessions where guest_id='"+x.g+"';");
 const r=complete(x,a);assert.equal(r.receipt.xp.reason,"no_play");assert.equal(r.receipt.xp.granted,0);
 });
 await check("unverified practice is playable, with no result, XP or reward eligibility",()=>{
 const x=guest(venue,false),a=start(x);assert.equal(a.verified_at_start,false);age(a);const r=complete(x,a);
 assert.equal(r.receipt.accepted,false);assert.equal(r.receipt.xp.granted,0);assert.equal(r.receipt.reason,"venue_verification_required");assert.equal(results(x.g),0);
 assert.equal(sql("select count(*)from public.guest_xp_events where guest_id='"+x.g+"';"),"0");
 });
 await check("too-fast and expired completions use DB time and do not award",()=>{
 const x=guest(),a=start(x);sql("update public.blockblast_attempts set started_at=clock_timestamp()+interval '1 minute' where id='"+a.id+"';");
 rejects(service(completeSQL(x,a)),"blast-too-fast");assert.equal(results(x.g),0);
 sql("update public.blockblast_attempts set started_at=now()-interval '3 hours',expires_at=now()-interval '1 minute'where id='"+a.id+"';");
 rejects(service(completeSQL(x,a)),"blast-attempt-expired");assert.equal(results(x.g),0);
 });
 await check("stale table, expired GPS, inactive table and disabled games reject trusted completion",()=>{
 for(const kind of ["stale","gps","table","module"]){
 const x=guest(),a=start(x);age(a);
 if(kind==="stale")sql("update public.guest_table_sessions set last_seen_at=now()-interval '3 minutes'where id='"+x.s+"';");
 if(kind==="gps")sql("update public.guest_venue_verifications set verified_at=now()-interval '1 hour',expires_at=now()-interval '1 minute'where guest_id='"+x.g+"';");
 if(kind==="table")sql("update public.venue_tables set is_active=false where id='"+table+"';");
 if(kind==="module")sql("update public.venue_module_settings set package='loyalty'where venue_id='"+venue+"';");
 rejects(service(completeSQL(x,a)),kind==="gps"?"venue_verification_required":kind==="module"?"module-disabled":"active_session_required");
 assert.equal(results(x.g),0);
 if(kind==="table")sql("update public.venue_tables set is_active=true where id='"+table+"';");
 if(kind==="module")sql("update public.venue_module_settings set package='games'where venue_id='"+venue+"';");
 }
 });
 await check("attempts cannot cross guest, venue, table-session or stable player account boundaries",()=>{
 const x=guest(),y=guest(otherVenue),a=start(x);age(a);
 rejects(service("select public.read_blockblast_attempt('"+x.g+"',null,'"+a.id+"');"),"blast-session-changed");
 rejects(service("select public.read_blockblast_attempt('"+y.g+"','"+y.s+"','"+a.id+"');"),"blast-attempt-not-found");
 sql("update public.guest_table_sessions set status='ended',ended_at=now()where id='"+x.s+"';");
 const next=sql("insert into public.guest_table_sessions(guest_id,venue_table_id)values('"+x.g+"','"+otherTable+"')returning id;");
 rejects(service("select public.read_blockblast_attempt('"+x.g+"','"+next+"','"+a.id+"');"),"blast-session-changed");
 assert.equal(results(x.g),0);
 const p=guest(),q=guest(),attempt=start(p);age(attempt);
 sql("update public.player_account_guests set player_account_id='"+q.account+"'where guest_id='"+p.g+"';");
 rejects(service(completeSQL(p,attempt)),"blast-player-changed");
 });
 await check("batch CAS and append-only history reject stale revisions and branches",()=>{
 const x=guest(),a=start(x);age(a);
 const checkpoint=Array.from({length:30},(_,n)=>({slot:n%3,row:Math.floor(n/8),col:n%8}));
 const first=json(service(completeSQL(x,a,0,checkpoint,1000,false)));assert.equal(first.issued_count,60);assert.equal(first.revision,1);
 rejects(service(completeSQL(x,a,0,checkpoint,1000,false)),"blast-history-conflict");
 const changed=checkpoint.map(m=>({...m}));changed[0].col=7;
 rejects(service(completeSQL(x,a,1,changed,1000,false)),"blast-history-conflict");
 // These are private-RPC checkpoint contract fixtures, not legal-game/browser proofs.
 });
 await check("concurrent exact completion produces one score and one XP event",async()=>{
 const x=guest(),a=start(x);age(a);const one=new Session(),two=new Session();
 await one.exec("begin;set local role service_role;"+completeSQL(x,a));
 const pid=Number(await two.exec("select pg_backend_pid();"));
 const waiting=two.exec(service(completeSQL(x,a)));await blocked(pid);await one.exec("commit;");
 const receipt=JSON.parse(await waiting);assert.equal(receipt.receipt.duplicate,true);one.close();two.close();
 assert.equal(results(x.g),1);assert.equal(sql("select count(*)from public.guest_xp_events where guest_id='"+x.g+"';"),"1");
 });
 await check("package change wins a row-lock race: no cross-package earning",async()=>{
 const x=guest(),a=start(x);age(a);const one=new Session(),two=new Session();
 await one.exec("begin;update public.venue_module_settings set package='loyalty'where venue_id='"+venue+"';");
 const pid=Number(await two.exec("select pg_backend_pid();"));const waiting=two.exec(service(completeSQL(x,a)));
 await blocked(pid);await one.exec("commit;");await assert.rejects(waiting,/module-disabled/);one.close();two.close();
 assert.equal(results(x.g),0);sql("update public.venue_module_settings set package='games'where venue_id='"+venue+"';");
 });
 await check("earning pins the table-session row until commit; subsequent old-session retry rejects",async()=>{
 const x=guest(),a=start(x);age(a);const one=new Session(),two=new Session();
 await one.exec("begin;set local role service_role;"+completeSQL(x,a));
 const pid=Number(await two.exec("select pg_backend_pid();"));
 const waiting=two.exec("update public.guest_table_sessions set status='ended',ended_at=now()where id='"+x.s+"';");
 await blocked(pid);await one.exec("commit;");await waiting;one.close();two.close();
 assert.equal(results(x.g),1);rejects(service(completeSQL(x,a)),"blast-session-changed");
 });
 await check("existing score and XP cooldowns reject a new completion without double credit",()=>{
 const x=guest(),a=start(x);age(a);complete(x,a);
 const b=start(x);age(b);const next=complete(x,b);
 assert.equal(next.receipt.reason,"cooldown");assert.equal(next.receipt.accepted,false);
 assert.equal(next.receipt.xp.reason,"cooldown");assert.equal(next.receipt.xp.granted,0);
 assert.equal(sql("select count(*)from public.guest_xp_events where guest_id='"+x.g+"';"),"1");
 });
 await check("existing XP daily cap still applies to verified scores",()=>{
 const x=guest(),a=start(x);age(a);complete(x,a);
 sql("update public.guest_xp_accounts set xp_total=90,xp_day_earned=90 where player_account_id='"+x.account+"';"+
 "update public.venue_xp_configs set multiplier=1,max_xp_per_action=40,cooldown_seconds=0 where venue_id='"+venue+"' and activity_name='blockblast';"+
 "update public.leaderboard_game_configs set result_cooldown_seconds=0 where game_key='blockblast';");
 const b=start(x);age(b);const second=complete(x,b);assert.equal(second.receipt.xp.granted,10);assert.equal(second.receipt.xp.xp_day_earned,100);
 const c=start(x);age(c);const third=complete(x,c);assert.equal(third.receipt.xp.granted,0);
 assert.equal(sql("select xp_day_earned from public.guest_xp_accounts where player_account_id='"+x.account+"';"),"100");
 sql("update public.venue_xp_configs set cooldown_seconds=60 where venue_id='"+venue+"'and activity_name='blockblast';");
 });
 await check("RLS, empty search_path, private helper permissions and service-only RPC grants",()=>{
 for(const role of ["anon","authenticated","service_role"])assert.equal(sql("select has_table_privilege('"+role+"','public.blockblast_attempts','select,insert,update,delete');"),"f");
 assert.equal(sql("select relrowsecurity from pg_class where oid='public.blockblast_attempts'::regclass;"),"t");
 for(const role of ["anon","authenticated"])for(const fn of ["start_blockblast_attempt(uuid,uuid,uuid,integer[])","read_blockblast_attempt(uuid,uuid,uuid)","advance_blockblast_attempt(uuid,uuid,uuid,integer,jsonb,integer,boolean)"])
 assert.equal(sql("select has_function_privilege('"+role+"','public."+fn+"','execute');"),"f");
 assert.equal(sql("select has_function_privilege('service_role','public.lock_blockblast_context(uuid,uuid)','execute');"),"f");
 assert.equal(sql("select count(*)from pg_proc where proname like '%blockblast%' and prosecdef and not coalesce(proconfig @> array['search_path=\"\"'],false);"),"0");
 });
 console.log(JSON.stringify({suite:"isolated PostgreSQL Block Blast",testsPassed:passed,remoteConnections:0}));
}catch(e){console.error(e.message);process.exitCode=1;}
finally{for(const s of sessions)s.close();if(running){const r=spawnSync(executable("pg_ctl"),["-D",dataDir,"status"],{env,stdio:"ignore",windowsHide:true});if(r.status===0)binary("pg_ctl",["-D",dataDir,"-m","immediate","-w","stop"]);}
 const resolved=path.resolve(root);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));assert.ok(path.basename(resolved).startsWith("arada-blast-pg-"));fs.rmSync(resolved,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
