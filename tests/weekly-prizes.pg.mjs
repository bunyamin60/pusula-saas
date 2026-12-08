// Real SQL tests on a new SCRAM-protected, loopback-only disposable cluster.
// Never loads .env, a Supabase backup, or a remote connection. Fixture data only.
// Run: node tests/weekly-prizes.pg.mjs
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-weekly-pg-"));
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

const owner=randomUUID(), other=randomUUID(), guest=randomUUID(), rival=randomUUID();
let venue, foreignVenue, member, foreignMember, table, session, account, week, past;
const service=(q)=>"begin;set local role service_role;"+q+"commit;";
const ownerSQL=(q,u=owner)=>asUser(u,q);
const hash=()=>createHash("sha256").update(randomUUID()).digest("hex");
const read=()=>json(service("select public.read_guest_weekly_prizes('"+guest+"',null);"));
const settings=(enabled=true,kind="product",description="Test coffee",discount=null)=>json(ownerSQL(
 "select public.save_owner_weekly_prizes('"+member+"',"+enabled+","+quote(kind)+","+(discount??"null")+","+quote(description)+");"));
const issue=(prize,h=hash())=>{json(service("select public.issue_weekly_prize_code('"+guest+"',null,'"+prize+"','"+h+"');"));return h;};
const preview=(h,m=member,u=owner)=>json(ownerSQL("select public.preview_weekly_prize_code('"+m+"','"+h+"');",u));
const redeemSQL=(h,k,m=member)=>"select public.redeem_weekly_prize_code('"+m+"','"+h+"','"+k+"');";
let prize, prize2;
try {
 const pw=path.join(root,"pw");fs.writeFileSync(pw,password);
 binary("initdb",["-D",dataDir,"-A","scram-sha-256","-U","loyalty_test","--pwfile="+pw,"--no-locale","-E","UTF8"]);fs.unlinkSync(pw);
 running=true;binary("pg_ctl",["-D",dataDir,"-l",path.join(root,"postgres.log"),"-o","-h 127.0.0.1 -p "+env.PGPORT+" -F -c log_statement=none -c log_min_error_statement=panic","-w","start"]);
 sql("create role anon;create role authenticated;create role service_role bypassrls;create schema auth;"+
 "create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,phone text,phone_confirmed_at timestamptz);"+
 "create table auth.identities(user_id uuid references auth.users(id),provider text);"+
 "create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;"+
 "grant usage on schema public,auth to anon,authenticated,service_role;");
 const dir=new URL("../supabase/migrations/",import.meta.url);
 const files=fs.readdirSync(dir).filter(f=>f.endsWith(".sql")&&f<"20261206120000").sort();
 for(const file of files){sql(fs.readFileSync(new URL(file,dir),"utf8"));if(file.startsWith("20261003141149"))sql("insert into public.venues(name,slug)values('Fixture','arada_cadde54');");}
 venue=sql("insert into public.venues(name,slug)values('TEST weekly','weekly_test')returning id;");
 foreignVenue=sql("insert into public.venues(name,slug)values('TEST other','weekly_other')returning id;");
 sql("insert into auth.users(id)values('"+owner+"'),('"+other+"');");
 member=sql("insert into public.venue_members(venue_id,user_id,role)values('"+venue+"','"+owner+"','owner')returning id;");
 foreignMember=sql("insert into public.venue_members(venue_id,user_id,role)values('"+foreignVenue+"','"+other+"','owner')returning id;");
 table=sql("insert into public.venue_tables(venue_id,name)values('"+venue+"','TEST 1')returning id;");
 sql("insert into public.guest_sessions(id)values('"+guest+"'),('"+rival+"');");
 account=sql("select player_account_id from public.player_account_guests where guest_id='"+guest+"';");
 session=sql("insert into public.guest_table_sessions(guest_id,venue_table_id)values('"+guest+"','"+table+"')returning id;");
 const rivalSession=sql("insert into public.guest_table_sessions(guest_id,venue_table_id)values('"+rival+"','"+table+"')returning id;");
 sql("insert into public.guest_venue_verifications(guest_id,venue_id,verification_method,expires_at)values('"+guest+"','"+venue+"','geolocation',now()+interval '30 minutes'),('"+rival+"','"+venue+"','geolocation',now()+interval '30 minutes');");
 week=sql("select date_trunc('week',timezone('Europe/Istanbul',clock_timestamp()))::date;");
 past=sql("select '"+week+"'::date-7;");
 // Historical results are fixture data on loopback PostgreSQL, not real DEV
 // scores and not a claim of physical GPS or browser acceptance.
 function result(g,s,k,category,score,w,when){
 return "insert into public.game_results(venue_id,guest_id,guest_table_session_id,game_key,category,raw_score,nickname,submission_key,week_start,eligible_for_league,reward_eligible,response_time_ms,submitted_at)values('"+
 venue+"','"+g+"','"+s+"',"+quote(k)+","+quote(category)+","+score+",'Fixture','"+randomUUID()+"','"+w+"',true,true,2000,"+when+");";
 }
 sql(result(guest,session,"quiz","turkey",200,past,"now()-interval '7 days'")+
 result(guest,session,"quiz","sport",300,past,"now()-interval '7 days'")+
 result(rival,rivalSession,"quiz","sport",100,past,"now()-interval '7 days'")+
 result(rival,rivalSession,"blockblast","",5000,past,"now()-interval '7 days'")+
 result(guest,session,"quiz","cafe",100,sql("select '"+past+"'::date-7;"),"now()-interval '14 days'"));
 sql(fs.readFileSync(new URL("20261206120000_v2_weekly_league_prizes.sql",dir),"utf8"));
 await check("new migration compiles against all existing V2 migrations",()=>assert.equal(files.length,32));
 await check("current disabled by default; next-week product and discount editable without changing current",()=>{
 const first=read();assert.equal(first.current.enabled,false);
 const saved=settings();assert.equal(saved.current.enabled,false);assert.equal(saved.next.enabled,true);
 assert.equal(saved.next.weekStart,sql("select '"+week+"'::date+7;"));
 const discount=settings(true,"discount","All drinks",20);assert.equal(discount.next.discountPercent,20);
 assert.equal(read().current.enabled,false);settings();
 });
 await check("owner cannot edit a foreign venue or grant a package",()=>{
 rejects(ownerSQL("select public.save_owner_weekly_prizes('"+foreignMember+"',true,'product',null,'Gift');"),"weekly-owner-required");
 sql("update public.venue_module_settings set package='loyalty' where venue_id='"+foreignVenue+"';");
 rejects(ownerSQL("select public.read_owner_weekly_prizes('"+foreignMember+"');",other),"weekly-games-required");
 });
 await check("invalid discount and missing terms rejected at DB boundary",()=>{
 rejects(ownerSQL("select public.save_owner_weekly_prizes('"+member+"',true,'discount',101,'Gift');"),"weekly-invalid-request");
 rejects(ownerSQL("select public.save_owner_weekly_prizes('"+member+"',true,'product',null,'');"),"weekly-invalid-request");
 });
 await check("active week cannot be closed",()=>rejects("select public.close_weekly_competition('"+venue+"','"+week+"');","weekly-not-ended"));
 await check("historical prize terms are snapshotted, one stable-account Quiz contribution despite categories",()=>{
 sql("insert into public.venue_weekly_prize_settings(venue_id,effective_week,enabled,prize_kind,description,updated_by)values('"+venue+"','"+past+"',true,'product','Original coffee','"+member+"');");
 const league=json("select json_agg(t) from public.calculate_weekly_league('"+venue+"','"+past+"')t;");
 assert.equal(league.find(x=>x.player_key===account).contributing_games,1);
 assert.equal(league.find(x=>x.player_key===account).total_league_points,100);
 const closed=json("select public.close_weekly_competition('"+venue+"','"+past+"');");prize=closed.prizeId;
 assert.ok(prize);const p=read().prizes.find(p=>p.id===prize);assert.equal(p.description,"Original coffee");
 assert.equal(sql("select winner_guest_id from public.get_weekly_league_winner('"+venue+"','"+past+"');"),guest);
 });
 await check("closing twice and cron catch-up cannot issue a second award",()=>{
 assert.equal(json("select public.close_weekly_competition('"+venue+"','"+past+"');").duplicate,true);
 json(service("select to_jsonb(public.close_due_weekly_competitions());"));
 assert.equal(sql("select count(*)from public.weekly_prizes where venue_id='"+venue+"';"),"1");
 });
 await check("Block Blast excluded; exact leaderboard and winner tie-breaks use stable account",()=>{
 const calc=sql("select pg_get_functiondef('public.get_reward_eligible_weekly_league_winner(uuid,date)'::regprocedure);");
 assert.match(calc,/l.player_key ASC/i);
 assert.equal(sql("select count(*) from public.calculate_weekly_league('"+venue+"','"+past+"') where contributing_games>1;"),"0");
 });
 await check("immutable terms, prizes and redemption audit cannot be changed or removed",()=>{
 rejects("update public.weekly_competitions set description='Changed' where venue_id='"+venue+"' and week_start='"+past+"';","weekly-immutable");
 rejects("delete from public.weekly_prizes where id='"+prize+"';","weekly-immutable");
 rejects("truncate public.weekly_prize_redemptions;","weekly-immutable");
 settings(true,"product","Future cake");assert.equal(read().prizes[0].description,"Original coffee");
 });
 await check("no eligible result => close with no winner and no prize",()=>{
 const empty=json("select public.close_weekly_competition('"+foreignVenue+"','"+past+"');");assert.equal(empty.prizeId,null);
 assert.equal(sql("select count(*) from public.get_weekly_league_winner('"+foreignVenue+"','"+past+"');"),"0");
 });
 await check("late trusted result rejected, even from service_role path",()=>{
 rejects(result(guest,session,"quiz","sport",400,past,"now()"),"weekly-week-closed");
 });
 await check("visible live leader and winner RPC choose the same stable account on an exact tie",()=>{
 const at=quote(week+"T12:00:00+03:00")+"::timestamptz";
 sql(result(guest,session,"quiz","turkey",200,week,at)+result(rival,rivalSession,"quiz","sport",200,week,at));
 const top=json(service("select to_jsonb(t)from public.get_guest_weekly_leaderboard('"+guest+"')t where rank=1;"));
 const winner=sql("select winner_guest_id from public.get_weekly_league_winner('"+venue+"','"+week+"');");
 assert.equal(top.player_key,sql("select player_account_id from public.player_account_guests where guest_id='"+winner+"';"));
 });
 await check("weekly close lock serializes in-flight eligible result insertion",async()=>{
 const s1=new Session(),s2=new Session();
 await s1.exec("begin;select pg_advisory_xact_lock(hashtextextended('weekly:"+venue+"',0));");
 const pid=Number(await s2.exec("select pg_backend_pid();"));
 const waiting=s2.exec(result(guest,session,"quiz","sport",400,past,"now()"));
 await blocked(pid);await s1.exec("commit;");await assert.rejects(waiting,/weekly-week-closed/);s1.close();s2.close();
 });
 await check("prize issuance validates current guest ownership and package, not client account or venue",()=>{
 const h=issue(prize);assert.equal(preview(h).description,"Original coffee");
 rejects(service("select public.issue_weekly_prize_code('"+rival+"',null,'"+prize+"','"+hash()+"');"),"weekly-prize-not-found");
 rejects(ownerSQL("select public.preview_weekly_prize_code('"+foreignMember+"','"+h+"');",other),"weekly-games-required");
 });
 await check("expired code rejected",()=>{
 const h=sql("select code_hash from public.weekly_prize_codes where prize_id='"+prize+"' order by created_at desc limit 1;");
 sql("update public.weekly_prize_codes set created_at=created_at-interval '4 minutes',expires_at=expires_at-interval '4 minutes' where code_hash='"+h+"';");
 rejects(ownerSQL("select public.preview_weekly_prize_code('"+member+"','"+h+"');"),"weekly-invalid-code");
 });
 await check("atomic cashier approval, exact retry and new-key replay protection",()=>{
 const h=issue(prize),k=randomUUID();const r=json(ownerSQL(redeemSQL(h,k)));assert.equal(r.duplicate,false);
 assert.equal(json(ownerSQL(redeemSQL(h,k))).duplicate,true);
 rejects(ownerSQL(redeemSQL(h,randomUUID())),"weekly-prize-used");
 rejects(ownerSQL(redeemSQL(hash(),k)),"weekly-idempotency-conflict");
 assert.equal(sql("select count(*)from public.weekly_prize_redemptions where prize_id='"+prize+"';"),"1");
 assert.equal(read().prizes.find(p=>p.id===prize).redeemed,true);
 });
 await check("concurrent close issues exactly one prize",async()=>{
 const earlier=sql("select '"+past+"'::date-7;");
 sql("insert into public.venue_weekly_prize_settings(venue_id,effective_week,enabled,prize_kind,description,updated_by)values('"+venue+"','"+earlier+"',true,'product','Older gift','"+member+"');");
 const s1=new Session(),s2=new Session();
 await s1.exec("begin;select public.close_weekly_competition('"+venue+"','"+earlier+"');");
 const pid=Number(await s2.exec("select pg_backend_pid();"));
 const waiting=s2.exec("select public.close_weekly_competition('"+venue+"','"+earlier+"');");
 await blocked(pid);await s1.exec("commit;");await waiting;s1.close();s2.close();
 prize2=sql("select id from public.weekly_prizes where venue_id='"+venue+"' and week_start='"+earlier+"';");assert.ok(prize2);
 assert.equal(sql("select count(*) from public.weekly_prizes where venue_id='"+venue+"' and week_start='"+earlier+"';"),"1");
 });
 await check("concurrent distinct-key redemption only spends once",async()=>{
 const h=issue(prize2),s1=new Session(),s2=new Session();
 await s1.exec("begin;set local role authenticated;set local request.jwt.claim.sub='"+owner+"';"+redeemSQL(h,randomUUID()));
 const pid=Number(await s2.exec("select pg_backend_pid();"));
 const waiting=s2.exec("begin;set local role authenticated;set local request.jwt.claim.sub='"+owner+"';"+redeemSQL(h,randomUUID()));
 await blocked(pid);await s1.exec("commit;");
 await assert.rejects(waiting,/weekly-prize-used/);s1.close();s2.close();
 assert.equal(sql("select count(*)from public.weekly_prize_redemptions where prize_id='"+prize2+"';"),"1");
 });
 await check("RLS and execute grants expose neither guest tables nor internal arbitrary-winner functions",()=>{
 for(const role of ["anon","authenticated","service_role"])
  for(const t of ["weekly_prizes","weekly_prize_codes","weekly_prize_redemptions","weekly_competitions","venue_weekly_prize_settings"])
   assert.equal(sql("select has_table_privilege('"+role+"','public."+t+"','select,insert,update,delete');"),"f");
 for(const f of ["weekly_guest_context(uuid,uuid)","weekly_owner_context(uuid)","ensure_weekly_competition(uuid,date)","close_weekly_competition(uuid,date)"])
  for(const role of ["anon","authenticated","service_role"])assert.equal(sql("select has_function_privilege('"+role+"','public."+f+"','execute');"),"f");
 assert.equal(sql("select count(*)from pg_class where relname in ('weekly_prizes','weekly_prize_codes','weekly_prize_redemptions','weekly_competitions','venue_weekly_prize_settings') and relrowsecurity;"),"5");
 assert.equal(sql("select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like '%weekly%' and p.prosecdef and not coalesce(p.proconfig @> array['search_path=\"\"'],false);"),"0");
 });
 await check("unauthenticated customer cannot call cashier or mark a prize spent",()=>{
 rejects("set role anon;select public.redeem_weekly_prize_code('"+member+"','"+hash()+"','"+randomUUID()+"');","permission denied");
 rejects(asUser(randomUUID(),"select public.read_owner_weekly_prizes('"+member+"');"),"weekly-owner-required");
 });
 await check("claimed accounts require their separate player session; revoked session cannot authorize reward access",()=>{
 sql("update public.player_accounts set auth_user_id='"+owner+"',verified_at=now()where id='"+account+"';");
 rejects(service("select public.read_guest_weekly_prizes('"+guest+"',null);"),"weekly-player-auth-required");
 const ps=sql("insert into public.player_auth_sessions(player_account_id,token_hash,expires_at)values('"+account+"','"+hash()+"',now()+interval '1 day')returning id;");
 assert.equal(json(service("select public.read_guest_weekly_prizes('"+guest+"','"+ps+"');")).ok,true);
 sql("update public.player_auth_sessions set revoked_at=now()where id='"+ps+"';");
 rejects(service("select public.read_guest_weekly_prizes('"+guest+"','"+ps+"');"),"weekly-player-auth-required");
 sql("update public.player_accounts set auth_user_id=null,verified_at=null where id='"+account+"';");
 });
 await check("stale guest cannot issue new code; GPS verification is not fabricated by reads",()=>{
 const count=sql("select count(*)from public.guest_venue_verifications;");
 sql("update public.guest_table_sessions set last_seen_at=now()-interval '3 minutes' where id='"+session+"';");
 rejects(service("select public.read_guest_weekly_prizes('"+guest+"',null);"),"weekly-session-required");
 assert.equal(sql("select count(*)from public.guest_venue_verifications;"),count);
 });
 // Follow-ups on the same populated, already exercised schema. Only isolated
 // fixtures use historical scores, altered heartbeat clocks or GPS rows.
 sql(fs.readFileSync(new URL("20261207120000_v2_blockblast_verified_attempts.sql",dir),"utf8"));
 const olderRights=sql("select json_agg(to_jsonb(p) order by id) from public.weekly_prizes p;");
 const olderRedemptions=sql("select json_agg(to_jsonb(r) order by id) from public.weekly_prize_redemptions r;");
 sql(fs.readFileSync(new URL("20261208120000_v2_flexible_game_rewards.sql",dir),"utf8"));
 const save = (scope, enabled=true, quota=2, memberId=member, kind="product", description="New reward") => json(ownerSQL(
   `select public.save_owner_game_reward('${memberId}','${scope}',${enabled},'${kind}',${kind === "discount" ? 15 : "null"},${quote(description)},${scope === "play" ? 1 : "null"},7,${quota},1);`));
 await check("Phase 3 migrates existing earned and redeemed rights without rewriting them",()=>{
   assert.equal(sql("select json_agg(to_jsonb(p)-array['scope','campaign_id','valid_until','play_ordinal'] order by id) from public.weekly_prizes p;"),olderRights);
   assert.equal(sql("select json_agg(to_jsonb(r) order by id) from public.weekly_prize_redemptions r;"),olderRedemptions);
 });
 await check("owner schedules Quiz and Block Blast independently and cannot change the current week",()=>{
   const quiz=save("quiz"),blast=save("blockblast",true,2,member,"discount");
   assert.equal(quiz.campaigns.quiz.current.enabled,false);
   assert.equal(quiz.campaigns.quiz.next.enabled,true);
   assert.equal(quiz.campaigns.quiz.effectiveWeek,sql(`select '${week}'::date+7;`));
   assert.equal(blast.campaigns.blockblast.next.discountPercent,15);
   assert.equal(blast.campaigns.overall.next.description,"Future cake");
   rejects(ownerSQL(`select public.save_owner_game_reward('${foreignMember}','quiz',true,'product',null,'Gift',null,7,1,1);`),"weekly-owner-required");
   rejects(ownerSQL(`select public.read_owner_game_rewards('${foreignMember}');`,other),"weekly-games-required");
 });
 await check("trusted game winner creates one immutable prize, historical untrusted Block Blast is excluded",()=>{
   sql(`insert into public.venue_game_reward_campaigns(venue_id,scope,effective_week,enabled,prize_kind,description,valid_days,total_quota,per_player_limit,updated_by)
        values('${venue}','quiz','${past}',true,'product','Past quiz',14,1,1,'${member}'),('${venue}','blockblast','${past}',true,'product','Past blast',14,1,1,'${member}');`);
   sql("select public.close_due_weekly_competitions();");
   sql("select public.close_due_weekly_competitions();");
   assert.equal(sql(`select count(*) from public.weekly_prizes where scope='quiz' and player_account_id='${account}';`),"1");
   assert.equal(sql(`select count(*) from public.weekly_prizes where scope='blockblast';`),"0");
   assert.equal(sql(`select (p.valid_until=c.ends_at+interval '14 days') from public.weekly_prizes p join public.weekly_competitions c using(venue_id,week_start) where p.scope='quiz';`),"t");
   assert.equal(sql(`select public.reward_campaign_can_issue(c,'${account}') from public.venue_game_reward_campaigns c where scope='quiz' and effective_week='${past}';`),"f");
   save("quiz",false);assert.equal(sql("select description from public.weekly_prizes where scope='quiz';"),"Past quiz");
 });
 await check("verified Block Blast can win and expired right remains in history but cannot issue a code",()=>{
   // This row is a private fixture on the isolated cluster. The Block Blast
   // provenance path itself is exercised by tests/blockblast.pg.mjs.
   const previous=sql(`select '${past}'::date-14;`);
   sql(`alter table public.game_results disable trigger zy_blockblast_result_provenance;
        alter table public.game_results disable trigger zz_weekly_result_insert;
        update public.guest_table_sessions set last_seen_at=now() where id='${session}';
        update public.guest_venue_verifications set expires_at=now()+interval '30 minutes' where guest_id='${guest}';
        ${result(guest,session,"blockblast","",600,previous,"now()-interval '21 days'")}
        alter table public.game_results enable trigger zy_blockblast_result_provenance;
        alter table public.game_results enable trigger zz_weekly_result_insert;
        insert into public.venue_game_reward_campaigns(venue_id,scope,effective_week,enabled,prize_kind,description,valid_days,updated_by)
        values('${venue}','blockblast','${previous}',true,'product','Expired blast',1,'${member}');
        select public.close_weekly_game_reward('${venue}','${previous}','blockblast');`);
   const id=sql("select id from public.weekly_prizes where scope='blockblast';");assert.ok(id);
   rejects(service(`select public.issue_weekly_prize_code('${guest}',null,'${id}','${hash()}');`),"weekly-prize-expired");
   assert.equal(read().prizes.find(p=>p.id===id).expired,true);
 });
 await check("play reward uses credited time, preserves XP clock and survives disable/retry",()=>{
   const initial=save("play");assert.equal(initial.campaigns.play.current.targetMinutes,1);
   assert.equal(save("play").campaigns.play.current.enabled,true);
   assert.equal(sql("select count(*) from public.venue_game_reward_campaigns where scope='play';"),"1");
   const beat=playing=>json(service(`select public.touch_guest_play_session('${guest}',${playing},'${session}');`));
   beat(false);
   for(let n=0;n<4;n++) {
     sql(`update public.guest_play_sessions set last_heartbeat_at=now()-interval '15 seconds' where player_account_id='${account}';`);
     const progress=beat(true);assert.equal(progress.credited_seconds,15);
   }
   const earned=beat(false);assert.ok(earned.play_prize.id);assert.equal(earned.elapsed_seconds,60);
   save("play",false);const disabled=beat(true);
   assert.equal(disabled.reward_enabled,false);assert.equal(disabled.play_prize.id,earned.play_prize.id);
   const codeHash=issue(earned.play_prize.id);
   assert.equal(preview(codeHash).scope,"play");
   const key=randomUUID();assert.equal(json(ownerSQL(redeemSQL(codeHash,key))).duplicate,false);
   assert.equal(json(ownerSQL(redeemSQL(codeHash,key))).duplicate,true);
   assert.equal(beat(false).play_prize,null);
 });
 await check("protected Phase 3 tables and settlement helpers remain private",()=>{
   for(const name of ["venue_game_reward_campaigns","weekly_game_reward_closures","play_reward_progress"]){
     assert.equal(sql(`select relrowsecurity from pg_class where oid='public.${name}'::regclass;`),"t");
     for(const role of ["anon","authenticated","service_role"])assert.equal(sql(`select has_table_privilege('${role}','public.${name}','select,insert,update,delete');`),"f");
   }
   assert.equal(sql("select has_function_privilege('authenticated','public.close_weekly_game_reward(uuid,date,text)','execute');"),"f");
 });
 console.log(JSON.stringify({suite:"isolated weekly and flexible game rewards PostgreSQL",testsPassed:passed,remoteConnections:0}));
}catch(e){console.error(e.message);process.exitCode=1;}
finally{
 for(const s of sessions)s.close();
 if(running){const state=spawnSync(executable("pg_ctl"),["-D",dataDir,"status"],{env,stdio:"ignore",windowsHide:true});if(state.status===0)binary("pg_ctl",["-D",dataDir,"-m","immediate","-w","stop"]);}
 const resolved=path.resolve(root);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));assert.ok(path.basename(resolved).startsWith("arada-weekly-pg-"));fs.rmSync(resolved,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
