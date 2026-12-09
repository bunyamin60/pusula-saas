// Real SQL tests on a new SCRAM-protected, loopback-only disposable cluster.
// Never loads .env, a Supabase backup, or a remote connection. Fixture data only.
// Run: node tests/unified-cashier.pg.mjs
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-cashier-pg-"));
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


const owner=randomUUID(), otherOwner=randomUUID(), guest=randomUUID(), rival=randomUUID();
const hash = () => createHash("sha256").update(randomUUID()).digest("hex");
const service = query => "begin;set local role service_role;"+query+"commit;";
const lit = value => value == null ? "null" : typeof value==="number" ? String(value) : quote(value);
let venue,foreignVenue,member,foreignMember,account,otherAccount,session,week;
let codes,game;
const seedCode=(g=guest,h=hash(),slug="cashier_a")=>{
  // Advance the issuance window on this disposable cluster only.
  sql("update public.loyalty_customer_codes set created_at=created_at-interval '11 seconds',expires_at=expires_at-interval '11 seconds' where guest_id="+lit(g)+";");
  json(service("select public.issue_loyalty_customer_code("+[g,slug,h,null].map(lit).join(",")+");"));
  return {hash:h,id:sql("select id from public.loyalty_customer_codes where code_hash="+lit(h)+" order by created_at desc limit 1;")};
};
const operation=(action,c,{m=member,key=null,match=null,reward=null,count=null,model=null}={})=>
  "select public.process_cashier_customer_code("+[m,c.hash,action,match,key,reward,count,model].map(lit).join(",")+");";
const call=(action,c,parameters={},u=owner)=>json(asUser(u,operation(action,c,parameters)));
const buy=(c,count,key=randomUUID(),model="PER_ITEM")=>call("stamp",c,{match:c.id,key,count,model});
const spend=(action,c,reward,key=randomUUID())=>call(action,c,{match:c.id,key,reward});
const countRows=(table,where)=>Number(sql("select count(*) from public."+table+" where "+where+";"));
function grantPrize(scope,player=account,validUntil=null) {
  const codeTime=validUntil?lit(validUntil)+"::timestamptz":"null";
  if(scope==="play"){
    const c=sql("insert into public.venue_game_reward_campaigns(venue_id,scope,enabled,prize_kind,description,target_minutes,updated_by) values("+
      [venue,"play"].map(lit).join(",")+",true,'product','Fixture drink',3,"+lit(member)+")returning id;");
    return sql("insert into public.weekly_prizes(venue_id,scope,campaign_id,player_account_id,play_ordinal,prize_kind,description,league_points,valid_until) values("+
      [venue,scope,c,player,1,"product","Fixture drink",1].map(lit).join(",")+","+codeTime+")returning id;");
  }
  return sql("insert into public.weekly_prizes(venue_id,week_start,scope,player_account_id,prize_kind,description,league_points,valid_until) values("+
    [venue,week,scope,player,"product","Fixture "+scope,100].map(lit).join(",")+","+codeTime+")returning id;");
}
try{
  const pass=path.join(root,"pw");fs.writeFileSync(pass,password);
  binary("initdb",["-D",dataDir,"-A","scram-sha-256","-U","loyalty_test","--pwfile="+pass,"--no-locale","-E","UTF8"]);fs.unlinkSync(pass);
  running=true;binary("pg_ctl",["-D",dataDir,"-l",path.join(root,"postgres.log"),"-o","-h 127.0.0.1 -p "+env.PGPORT+" -F","-w","start"]);
  sql("create role anon;create role authenticated;create role service_role bypassrls;create schema auth;"+
    "create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,phone text,phone_confirmed_at timestamptz);"+
    "create table auth.identities(user_id uuid references auth.users(id),provider text);"+
    "create function auth.uid()returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;"+
    "grant usage on schema public,auth to anon,authenticated,service_role;");
  const dir=new URL("../supabase/migrations/",import.meta.url);
  const files=fs.readdirSync(dir).filter(f=>f.endsWith(".sql")&&f<"20261208130000").sort();
  for(const f of files){
    sql(fs.readFileSync(new URL(f,dir),"utf8"));
    if(f.startsWith("20261003141149"))sql("insert into public.venues(name,slug)values('Fixture','arada_cadde54');");
  }
  venue=sql("insert into public.venues(name,slug)values('Fixture A','cashier_a')returning id;");
  foreignVenue=sql("insert into public.venues(name,slug)values('Fixture B','cashier_b')returning id;");
  sql("insert into auth.users(id)values("+lit(owner)+"),("+lit(otherOwner)+");"+
    "update public.venue_module_settings set loyalty_enabled=true where venue_id="+lit(venue)+";"+
    "insert into public.venue_loyalty_settings(venue_id,stamp_goal,reward_description,campaign_model) values("+lit(venue)+",3,'Fixture loyalty','PER_ITEM');");
  member=sql("insert into public.venue_members(venue_id,user_id,role)values("+[venue,owner,"owner"].map(lit).join(",")+")returning id;");
  foreignMember=sql("insert into public.venue_members(venue_id,user_id,role)values("+[foreignVenue,otherOwner,"owner"].map(lit).join(",")+")returning id;");
  const table=sql("insert into public.venue_tables(venue_id,name)values("+lit(venue)+",'Fixture table')returning id;");
  sql("insert into public.guest_sessions(id)values("+lit(guest)+"),("+lit(rival)+");");
  function attach(g){return sql("insert into public.guest_table_sessions(guest_id,venue_table_id)values("+[g,table].map(lit).join(",")+")returning id;");}
  session=attach(guest);attach(rival);
  account=sql("select player_account_id from public.player_account_guests where guest_id="+lit(guest)+";");
  otherAccount=sql("select player_account_id from public.player_account_guests where guest_id="+lit(rival)+";");
  week=sql("select date_trunc('week',timezone('Europe/Istanbul',now()))::date-7;");
  sql("select public.ensure_weekly_competition("+[venue,week].map(lit).join(",")+");");
  const legacyGame=grantPrize("overall"),legacyHash=hash();
  json(service("select public.issue_weekly_prize_code("+[guest,null,legacyGame,legacyHash].map(lit).join(",")+");"));
  codes=seedCode();
  sql(fs.readFileSync(new URL("20261208130000_v2_unified_cashier.sql",dir),"utf8"));
  await check("full deployed history compiles and legacy issued codes and rights remain valid",()=>{
    assert.equal(files.length,35);
    assert.equal(call("preview",codes).ok,true);
    const used=json(asUser(owner,"select public.redeem_weekly_prize_code("+[member,legacyHash,randomUUID()].map(lit).join(",")+");"));
    assert.equal(used.ok,true);
  });
  game={quiz:grantPrize("quiz"),blockblast:grantPrize("blockblast",otherAccount),play:grantPrize("play"),expired:grantPrize("play",account,"2000-01-01")};
  await check("owner sees own matching tenant balance, game types and unexpired own rights only",()=>{
    const p=call("preview",codes).customer;
    assert.equal(p.matchId,codes.id);assert.equal(p.loyalty.balance,0);
    assert.deepEqual(p.gameRewards.map(g=>g.id).sort(),[game.play,game.quiz].sort());
    assert.equal(call("preview",codes,{m:foreignMember},otherOwner).reason,"loyalty-code-invalid");
    rejects(asUser(otherOwner,operation("preview",codes)),"loyalty-owner-required");
    assert.equal(countRows("loyalty_customer_codes","id="+lit(codes.id)+" and consumed_at is null"),1);
  });
  let loyaltyRight;
  await check("one stamp action uses a matched code; exact receipt retries cannot add stamps again",()=>{
    const key=randomUUID(),r=buy(codes,3,key);
    assert.equal(r.stamps_awarded,3);assert.equal(r.customer.loyalty.balance,0);
    loyaltyRight=r.customer.loyalty.availableRewards[0].rewardId;
    assert.equal(buy(codes,3,key).duplicate,true);
    assert.equal(buy(codes,2,key).reason,"loyalty-idempotency-conflict");
    assert.equal(spend("game-reward",codes,game.quiz,key).reason,"loyalty-code-used");
    assert.equal(call("preview",codes).reason,"loyalty-code-used");
    assert.equal(countRows("loyalty_stamp_events","player_account_id="+lit(account)),1);
  });
  await check("game reward is atomic, idempotent, rejects altered reward/replay and preserves loyalty",()=>{
    const c=seedCode(),key=randomUUID();
    assert.equal(spend("game-reward",c,game.blockblast).reason,"loyalty-reward-not-found");
    assert.equal(spend("game-reward",c,game.expired).reason,"weekly-prize-expired");
    assert.equal(countRows("weekly_prize_codes","prize_id="+lit(game.expired)),0);
    assert.equal(spend("game-reward",c,game.quiz,key).duplicate,false);
    assert.equal(spend("game-reward",c,game.quiz,key).duplicate,true);
    assert.equal(spend("game-reward",c,game.play,key).reason,"loyalty-idempotency-conflict");
    assert.equal(spend("loyalty-reward",c,loyaltyRight).reason,"loyalty-code-used");
    assert.equal(spend("game-reward",c,game.quiz).reason,"loyalty-code-used");
    assert.equal(countRows("weekly_prize_redemptions","prize_id="+lit(game.quiz)),1);
    assert.equal(countRows("loyalty_reward_redemptions","reward_id="+lit(loyaltyRight)),0);
  });
  await check("loyalty reward uses the same form code and leaves play reward available",()=>{
    const c=seedCode(),key=randomUUID(),r=spend("loyalty-reward",c,loyaltyRight,key);
    assert.equal(r.ok,true);assert.equal(r.customer.loyalty.availableRewardsCount,0);
    assert.ok(r.customer.gameRewards.some(p=>p.id===game.play));
    assert.equal(spend("loyalty-reward",c,loyaltyRight,key).duplicate,true);
    assert.equal(countRows("loyalty_reward_redemptions","reward_id="+lit(loyaltyRight)),1);
  });
  await check("expired, invalidated, reused and stale-session code handling",()=>{
    const old=seedCode(),newer=seedCode();
    assert.equal(buy(old,1).reason,"loyalty-code-invalid");
    assert.equal(call("stamp",newer,{match:old.id,key:randomUUID(),count:1,model:"PER_ITEM"}).reason,"loyalty-code-invalid");
    sql("update public.guest_table_sessions set last_seen_at=now()-interval '3 minutes' where id="+lit(session)+";");
    assert.equal(call("preview",newer).reason,"loyalty-code-session-required");
    sql("update public.guest_table_sessions set last_seen_at=now() where id="+lit(session)+";");
    sql("update public.loyalty_customer_codes set created_at=now()-interval '3 minutes 1 second',expires_at=now()-interval '1 second' where id="+lit(newer.id)+";");
    assert.equal(call("preview",newer).reason,"loyalty-code-invalid");
  });
  await check("games-only supports game codes; loyalty-only cannot preview or consume game rights",()=>{
    sql("update public.venue_module_settings set loyalty_enabled=false where venue_id="+lit(venue)+";");
    const c=seedCode();assert.equal(call("preview",c).customer.loyalty,null);
    assert.equal(buy(c,1).reason,"loyalty-module-disabled");
    sql("update public.venue_module_settings set package='loyalty' where venue_id="+lit(venue)+";");
    assert.equal(call("preview",c).customer.gameRewards.length,0);
    assert.equal(spend("game-reward",c,game.play).reason,"weekly-games-required");
    sql("update public.venue_module_settings set package='games',loyalty_enabled=true where venue_id="+lit(venue)+";");
  });
  await check("simultaneous stamp and game redemption with the same code commit only one operation",async()=>{
    sql("delete from public.loyalty_code_attempts where member_id="+lit(member)+";");
    const c=seedCode(),a=new Session(),b=new Session();
    await a.exec("begin;set local role authenticated;set local request.jwt.claim.sub="+lit(owner)+";"+operation("game-reward",c,{match:c.id,key:randomUUID(),reward:game.play}));
    const pid=Number(await b.exec("select pg_backend_pid();"));
    const waiting=b.exec(asUser(owner,operation("stamp",c,{match:c.id,key:randomUUID(),count:1,model:"PER_ITEM"})));
    await blocked(pid);await a.exec("commit;");const outcome=JSON.parse(await waiting);a.close();b.close();
    assert.equal(outcome.reason,"loyalty-code-used");
    assert.equal(countRows("weekly_prize_redemptions","prize_id="+lit(game.play)),1);
    assert.equal(countRows("loyalty_stamp_events","player_account_id="+lit(account)),1);
  });
  await check("legacy and unified share failed lookup rate limits and private RPC grants",()=>{
    sql("delete from public.loyalty_code_attempts where member_id="+lit(member)+";");
    for(let i=0;i<29;i++)assert.equal(call("preview",{hash:hash()}).reason,"loyalty-code-invalid");
    assert.equal(json(asUser(owner,"select public.preview_loyalty_customer_code("+[member,hash()].map(lit).join(",")+");")).reason,"loyalty-code-invalid");
    assert.equal(call("preview",{hash:hash()}).reason,"loyalty-code-attempt-limit");
    for(const role of ["anon","service_role"])assert.equal(sql("select has_function_privilege("+lit(role)+",'public.process_cashier_customer_code(uuid,text,text,uuid,uuid,uuid,integer,text)','execute');"),"f");
    assert.equal(sql("select has_table_privilege('authenticated','public.loyalty_customer_codes','select,insert,update,delete');"),"f");
  });
  console.log(JSON.stringify({suite:"isolated unified cashier PostgreSQL",testsPassed:passed,remoteConnections:0}));
}catch(e){console.error(e.message);process.exitCode=1;}
finally{
  for(const s of sessions)s.close();
  if(running){const r=spawnSync(executable("pg_ctl"),["-D",dataDir,"status"],{env,stdio:"ignore",windowsHide:true});if(r.status===0)binary("pg_ctl",["-D",dataDir,"-m","immediate","-w","stop"]);}
  const resolved=path.resolve(root);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));assert.ok(path.basename(resolved).startsWith("arada-cashier-pg-"));
  fs.rmSync(resolved,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
