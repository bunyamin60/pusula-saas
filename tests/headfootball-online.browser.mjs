// Isolated integration: real Chrome + real PostgreSQL + a Phoenix-compatible
// test relay enforcing the production RLS function. No hosted Supabase access.
// App source has no fixture flag, fake GPS path or test authorization override.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import vm from "node:vm";
import { createRequire } from "node:module";
import { randomUUID, randomBytes, createHmac, timingSafeEqual, webcrypto } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import ts from "typescript";
import { controlsRegression } from './helpers/football-controls.browser.mjs';
const require = createRequire(import.meta.url), { WebSocketServer, WebSocket } = require("next/dist/compiled/ws");
const repo = process.cwd(), root = fs.mkdtempSync(path.join(os.tmpdir(), "arada-online-browser-")), app = path.join(root, "app-fixture");
const entrySmoke = process.argv.includes('--entry-smoke');
const controlsOnly = process.argv.includes('--controls-only');
const bin = "C:/Program Files/PostgreSQL/17/bin", data = path.join(root, "pgdata");
const key = randomBytes(32).toString("hex"), cookieKey = randomBytes(32).toString("hex"), password = randomBytes(32).toString("base64url");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PG|SUPABASE|DATABASE_URL|NEXT_PUBLIC_|HEADFOOTBALL|ECONOMY|PLAYER_)/i.test(k)));
async function freePort() { const s = net.createServer(); await new Promise(ok => s.listen(0,"127.0.0.1",ok)); const p = s.address().port; await new Promise(ok=>s.close(ok)); return p; }
const pgPort = await freePort(), apiPort = await freePort(), nextPort = await freePort();
Object.assign(env,{PGHOST:"127.0.0.1",PGPORT:String(pgPort),PGUSER:"football_test",PGDATABASE:"postgres",PGPASSWORD:password,PGSSLMODE:"disable"});
const origin=`http://127.0.0.1:${nextPort}`, apiOrigin=`http://127.0.0.1:${apiPort}`;
function binary(n,args,input){const r=spawnSync(path.join(bin,n+".exe"),args,{env,input,encoding:"utf8",windowsHide:true,timeout:30000,...(n==="pg_ctl"?{stdio:"ignore"}:{})});if(r.error||r.status)throw Error(n+": "+(r.stderr??r.error?.message));return r.stdout?.trim();}
const sql=q=>binary("psql",["-X","-q","-A","-t","--no-password","-v","ON_ERROR_STOP=1"],q);
const lit=v=>v==null?"null":"'"+String(v).replaceAll("'","''")+"'";
const json=q=>JSON.parse(sql(q));
function load(file,deps,extra={}){const{outputText}=ts.transpileModule(fs.readFileSync(path.join(repo,file),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});const exports={};vm.runInNewContext(outputText,{exports,Response,Request,URL,Buffer,TextEncoder,crypto:webcrypto,...extra,require(n){assert.ok(n in deps,"Unexpected dependency "+n);return deps[n];}});return exports;}
const v1=randomUUID(),v2=randomUUID(),t1=randomUUID(),t2=randomUUID(),t3=randomUUID(),g1=randomUUID(),g2=randomUUID(),g3=randomUUID(),s1=randomUUID(),s2=randomUUID(),s3=randomUUID(),account=randomUUID();
const guestSession=new Map([[g1,s1],[g2,s2],[g3,s3]]), cookies=new Map();
for(const guest of guestSession.keys())cookies.set(guest,guest+"."+createHmac("sha256",cookieKey).update(guest).digest("hex"));
const metrics={broadcasts:0,snapshots:0,inputs:0,activeInputs:0,hostMoved:false,peerMoved:false,renewals:0,deniedPublishes:0,joins:0,http:0,economyRequests:0,externalRequests:0,rtts:[]};
const tickets=new Map(),firstTickets=new Map(),sockets=new Set(),browserErrors=[],checks=[],relayEvents=[];
const pages=[];
let database=false,nextProcess,server,wss,browsers=[],phase='setup',nextLog='';
try{
 fs.writeFileSync(path.join(root,"password.private"),password);
 binary("initdb",["-D",data,"-U","football_test","--pwfile="+path.join(root,"password.private"),"--auth-host=scram-sha-256","--auth-local=scram-sha-256","--encoding=UTF8","--no-locale"]);
 binary("pg_ctl",["-D",data,"-l",path.join(root,"postgres.log"),"-o",`-h 127.0.0.1 -p ${pgPort}`,"-w","start"]);database=true;
 sql(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 create function auth.jwt() returns jsonb language sql stable as $$select nullif(current_setting('request.jwt.claims',true),'')::jsonb$$;
 create schema realtime;create function realtime.topic() returns text language sql stable as $$select current_setting('realtime.topic',true)$$;
 create table realtime.messages(extension text,topic text);alter table realtime.messages enable row level security;grant usage on schema public,auth,realtime to anon,authenticated,service_role;`);
 const migration=n=>fs.readFileSync(path.join(repo,"supabase/migrations",n),"utf8");
 for(const n of ["20261003141149_v2_core.sql","20261124120000_v2_venue_module_entitlements.sql","20261209120000_v2_headfootball_preference.sql"])sql(migration(n));
 sql(`create table public.guest_sessions(id uuid primary key);
 create table public.guest_table_sessions(id uuid primary key,guest_id uuid,venue_table_id uuid,status text,last_seen_at timestamptz);
 create table public.guest_venue_verifications(guest_id uuid,venue_id uuid,expires_at timestamptz);
 create table public.player_accounts(id uuid primary key,display_name text);
 create table public.player_account_guests(guest_id uuid,player_account_id uuid);
 insert into public.venues(id,name,slug) values('${v1}','Isolated fixture','fixture_cafe'),('${v2}','Other fixture','fixture_other');
 insert into public.venue_tables(id,venue_id,name) values('${t1}','${v1}','Fixture 1'),('${t2}','${v1}','Fixture 2'),('${t3}','${v2}','Other');
 insert into public.guest_sessions values('${g1}'),('${g2}'),('${g3}');
 insert into public.guest_table_sessions values('${s1}','${g1}','${t1}','active',now()),('${s2}','${g2}','${t2}','active',now()),('${s3}','${g3}','${t3}','active',now());
 insert into public.guest_venue_verifications values('${g1}','${v1}',now()+interval '30 minutes'),('${g2}','${v1}',now()+interval '30 minutes'),('${g3}','${v2}',now()+interval '30 minutes');
 insert into public.player_accounts values('${account}','Fixture Kaptan');insert into public.player_account_guests values('${g1}','${account}');`);
 sql(migration("20261124130000_v2_guest_module_context.sql"));sql(migration("20261209130000_v2_headfootball_realtime_identity.sql"));
 const client={
  async rpc(n,a){try{let data;if(n==="get_guest_module_context")data=json(`select coalesce(json_agg(t),'[]') from public.get_guest_module_context(${lit(a.p_guest_id)}) t`);
   else{assert.equal(n,"headfootball_room_command");data=json(`select public.headfootball_room_command(${lit(a.p_guest)},${lit(a.p_session)},${lit(a.p_action)},${lit(a.p_room)},${lit(a.p_code)},${lit(a.p_name)},${a.p_checkpoint?lit(JSON.stringify(a.p_checkpoint))+"::jsonb":"null"})`);}return{data,error:null};}
   catch(e){return{data:null,error:{code:"P0001",message:e.message.includes("football-verification-required")?"football-verification-required":"fixture-sql-failed"}};}},
  from(table){assert.equal(table,"venue_module_settings");let venue;const q={select(){return q;},eq(k,v){assert.equal(k,"venue_id");venue=v;return q;},async maybeSingle(){return{data:json(`select to_jsonb(t) from public.venue_module_settings t where venue_id=${lit(venue)}`),error:null};}};return q;}
 };
 const contracts=load("lib/venueModules.ts",{}),modules=load("lib/venueModulesServer.ts",{"server-only":{},"@/lib/venueModules":contracts});
 const gate=load("lib/guestGameAccessServer.ts",{"server-only":{},"next/server":{NextResponse:Response},"@/lib/supabaseAdmin":{getSupabaseAdmin:()=>client},"@/lib/venueModulesServer":modules});
 const access=load("lib/headFootballAccessServer.ts",{"server-only":{},"@/lib/guestGameAccessServer":gate,"@/lib/supabaseAdmin":{getSupabaseAdmin:()=>client},"@/lib/venueModulesServer":modules});
 const physics=load("lib/headFootballPhysics.ts",{}),wire=load("lib/headFootballRealtime.ts",{"@/lib/headFootballPhysics":physics});
 const backend=load("lib/headFootballRealtimeServer.ts",{"server-only":{},"node:crypto":await import("node:crypto"),"@/lib/supabaseAdmin":{getSupabaseAdmin:()=>client},"@/lib/headFootballAccessServer":access,"@/lib/guestGameAccessServer":gate,"@/lib/venueModulesServer":modules,"@/lib/headFootballRealtime":wire},{process:{env:{NEXT_PUBLIC_SUPABASE_URL:"https://hnepinhcquflinyxxdnj.supabase.co",HEADFOOTBALL_REALTIME_PROJECT_REF:"hnepinhcquflinyxxdnj",HEADFOOTBALL_REALTIME_JWT_SECRET:key}}});
 const device=load("lib/deviceCookie.ts",{"next/server":{NextResponse:Response}},{process:{env:{ECONOMY_COOKIE_SECRET:cookieKey}}});
 const route=load("app/api/headfootball/rooms/route.ts",{"@/lib/deviceCookie":device,"@/lib/headFootballRealtimeServer":backend,"@/lib/guestGameAccessServer":gate,"@/lib/tenant":{sanitizeTenantId:s=>typeof s==="string"&&/^[a-z_]{2,64}$/.test(s)?s:null}});
 function decode(token){const [h,p,s]=String(token??"").split('.');if(!s)return null;const signature=createHmac('sha256',key).update(h+'.'+p).digest();let supplied;try{supplied=Buffer.from(s,'base64url');}catch{return null;}if(supplied.length!==signature.length||!timingSafeEqual(signature,supplied))return null;try{const j=JSON.parse(Buffer.from(p,'base64url'));return j.exp>Date.now()/1000?j:null;}catch{return null;}}
 function permission(j,topic,write){return sql(`begin;set local role anon;set local request.jwt.claims=${lit(JSON.stringify(j))};select public.headfootball_channel_allowed(${lit(topic)},${write});rollback;`)==="t";}
 server=http.createServer(async(req,res)=>{try{
  metrics.http++;const u=new URL(req.url,apiOrigin),parts=[];for await(const part of req)parts.push(part);const body=Buffer.concat(parts);
  const headers={...req.headers,origin:req.headers.origin??origin};delete headers.host;
  const r=new Request(origin+u.pathname+u.search,{method:req.method,headers,...(req.method!=="GET"?{body}: {})});
  const d=await device.resolveDevice(r);
  if(/economy|leaderboard|reward|prize/.test(u.pathname))metrics.economyRequests++;
  let response;
  if(u.pathname==="/api/headfootball/rooms"){
   response=await route.POST(r);const data=await response.clone().json();
   if(data.token){tickets.set(d.id,data.token);if(!firstTickets.has(d.id))firstTickets.set(d.id,data.token);else metrics.renewals++;}
  }else if(u.pathname==="/api/headfootball/access")response=Response.json({ok:true,...await access.requireHeadFootball(d.id,u.searchParams.get('tenant'))});
  else if(u.pathname==="/api/player/account")response=Response.json({ok:true,account:{display_name:d.id===g1?"Fixture Kaptan":null}});
  else if(u.pathname==="/api/guest/session"){
   assert.ok(guestSession.has(d.id));sql(`update public.guest_table_sessions set last_seen_at=now() where id=${lit(guestSession.get(d.id))}`);
   response=Response.json({ok:true,guestId:d.id,table:{sessionId:guestSession.get(d.id),venueId:d.id===g3?v2:v1,venueSlug:d.id===g3?"fixture_other":"fixture_cafe",tableId:d.id===g1?t1:t2,tableName:"Fixture",venueVerified:true}});
  }else response=Response.json({error:"fixture-not-found"},{status:404});
  res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
 }catch{res.writeHead(500,{'content-type':'application/json'});res.end('{"ok":false,"reason":"fixture-request-failed"}');}});
 await new Promise(ok=>server.listen(apiPort,"127.0.0.1",ok));
 wss=new WebSocketServer({server});
 wss.on('connection',ws=>{const joined=new Map();sockets.add(ws);ws.on('close',()=>sockets.delete(ws));
  const reply=(frame,status,response={})=>ws.send(JSON.stringify([frame[0],frame[1],frame[2],'phx_reply',{status,response}]));
  ws.on('message',raw=>{try{
   let frame;
   if(raw[0]===3){
    // Supabase Realtime v2 encodes client Broadcast as a binary type-3 frame.
    const sizes=[raw[1],raw[2],raw[3],raw[4],raw[5]];let offset=7;
    const fields=sizes.map(size=>{const value=raw.subarray(offset,offset+size).toString('utf8');offset+=size;return value;});
    assert.equal(raw[6],1);frame=[fields[0],fields[1],fields[2],'broadcast',{type:'broadcast',event:fields[3],payload:JSON.parse(raw.subarray(offset).toString('utf8'))}];
   }else{const parsed=JSON.parse(raw.toString());frame=Array.isArray(parsed)?parsed:[parsed.join_ref,parsed.ref,parsed.topic,parsed.event,parsed.payload];}
   const [joinRef,,topic,event,payload]=frame;
   if(relayEvents.length<30)relayEvents.push({event,topic:topic?.split(':').at(-1),private:payload?.config?.private});
   if(event==='heartbeat'){reply(frame,'ok');return;}
   if(event==='phx_leave'){joined.delete(topic);reply(frame,'ok');return;}
   const bare=topic.replace(/^realtime:/,'');
   if(event==='phx_join'){
    const j=decode(payload.access_token);const read=!!j&&permission(j,bare,false),write=!!j&&permission(j,bare,true);
    if(!payload.config?.private||(!read&&!write)){relayEvents.push({denied:true,read,write,signatureAccepted:!!j});reply(frame,'error',{reason:'not-authorized'});return;}
    joined.set(topic,{j,read,write,joinRef});metrics.joins++;reply(frame,'ok');return;
   }
   const own=joined.get(topic);if(!own)return;
   if(event==='access_token'){
    const j=decode(payload.access_token);if(!j){ws.send(JSON.stringify([joinRef,null,topic,'phx_error',{}]));return;}
    joined.set(topic,{j,read:permission(j,bare,false),write:permission(j,bare,true),joinRef});return;
   }
   if(event==='broadcast'){
    if(!own.write||own.j.exp<=Date.now()/1000){metrics.deniedPublishes++;reply(frame,'error',{reason:'not-authorized'});return;}
    metrics.broadcasts++;if(payload.event==='snapshot'){metrics.snapshots++;metrics.hostMoved ||= Math.abs(payload.payload.match.players[0].x-260)>40;metrics.peerMoved ||= Math.abs(payload.payload.match.players[1].x-740)>40;}if(payload.event==='controls'){metrics.inputs++;if(Object.values(payload.payload.controls).some(Boolean))metrics.activeInputs++;}
    for(const target of sockets){if(target===ws)continue;const sub=target.fixtureJoined?.get(topic);if(sub?.read&&sub.j.exp>Date.now()/1000)target.send(JSON.stringify([sub.joinRef,null,topic,'broadcast',payload]));}
    reply(frame,'ok');
   }
  }catch(e){relayEvents.push({protocolError:e.message.slice(0,90)});ws.close(1008,'invalid-protocol');}});ws.fixtureJoined=joined;
 });
 // Build a lean temporary Next app from unchanged production component sources.
 fs.mkdirSync(app,{recursive:true});
 for(const dir of ['components','lib','config'])fs.cpSync(path.join(repo,dir),path.join(app,dir),{recursive:true});
 fs.symlinkSync(path.join(repo,'node_modules'),path.join(app,'node_modules'),'junction');
 fs.copyFileSync(path.join(repo,'package.json'),path.join(app,'package.json'));fs.copyFileSync(path.join(repo,'tsconfig.json'),path.join(app,'tsconfig.json'));
 for(const d of ['app/[tenant]/headfootball','app/api/[...segments]'])fs.mkdirSync(path.join(app,d),{recursive:true});
 fs.writeFileSync(path.join(app,'app/layout.tsx'),`export default function Layout({children}:{children:React.ReactNode}){return <html lang="tr"><body style={{margin:0}}>{children}</body></html>}`);
 fs.writeFileSync(path.join(app,'app/[tenant]/headfootball/page.tsx'),entrySmoke ? `import {HeadFootballEntry} from '@/components/HeadFootballGame';export default function Page(){return <HeadFootballEntry tenantId="fixture_cafe"/>}` : `"use client";import {useEffect} from 'react';import {HeadFootballOnline} from '@/components/HeadFootballOnline';import {syncGuestTableSession} from '@/lib/tableSession';export default function Page(){useEffect(()=>{const t=setInterval(()=>void syncGuestTableSession({tenantId:'fixture_cafe',action:'touch'}),40000);return()=>clearInterval(t)},[]);return <HeadFootballOnline tenantId="fixture_cafe"/>}`);
 fs.writeFileSync(path.join(app,'app/api/[...segments]/route.js'),`async function forward(r){const u=new URL(r.url);const a=await fetch(${JSON.stringify(apiOrigin)}+u.pathname+u.search,{method:r.method,headers:r.headers,...(r.method==='GET'?{}:{body:await r.arrayBuffer()})});return new Response(a.body,{status:a.status,headers:a.headers})}export{forward as GET,forward as POST}`);
 fs.writeFileSync(path.join(app,'next.config.ts'),'export default { devIndicators:false };');
 const childEnv={...env,NEXT_TELEMETRY_DISABLED:'1',NEXT_PUBLIC_SUPABASE_URL:apiOrigin,NEXT_PUBLIC_SUPABASE_ANON_KEY:'fixture-public-key',ECONOMY_COOKIE_SECRET:cookieKey};
 nextProcess=spawn(process.execPath,[path.join(repo,'node_modules/next/dist/bin/next'),'dev','--webpack','--hostname','127.0.0.1','--port',String(nextPort)],{cwd:app,env:childEnv,windowsHide:true,stdio:['ignore','pipe','pipe']});
 nextProcess.stdout.on('data',d=>nextLog+=d);nextProcess.stderr.on('data',d=>nextLog+=d);
 for(let n=0;n<90;n++){if(nextLog.includes('Ready in'))break;if(nextProcess.exitCode!=null)throw Error('ISOLATED_NEXT_START_FAILED');await new Promise(ok=>setTimeout(ok,500));}
 assert.ok(nextLog.includes('Ready in'));
 const{chromium}=await import('file:///C:/Users/bunya/AppData/Local/npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
 for(const guest of [g1,g2]){
  const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});browsers.push(browser);
  const context=await browser.newContext({viewport:{width:844,height:390},isMobile:true,hasTouch:true});
  await context.route('**/*',r=>{const host=new URL(r.request().url()).hostname;if(host!=='127.0.0.1'&&host!=='localhost'){metrics.externalRequests++;return r.abort();}return r.continue();});
  await context.addCookies([{name:'arada_device',value:cookies.get(guest),domain:'127.0.0.1',path:'/',httpOnly:true,sameSite:'Lax'}]);
  const page=await context.newPage();page.on('pageerror',e=>browserErrors.push(e.message));pages.push(page);await page.goto(origin+'/fixture_cafe/headfootball');
 }
 const[p1,p2]=pages;
 if(entrySmoke)for(const page of pages)await page.getByRole('button',{name:'Online Oyna',exact:true}).click();
 phase='profile';await p1.waitForFunction(()=>document.querySelector('input[aria-label="Oyuncu adın"]')?.value==='Fixture Kaptan');
 await p1.getByRole('textbox',{name:'Oyuncu adın'}).waitFor();assert.equal(await p1.getByRole('textbox',{name:'Oyuncu adın'}).inputValue(),'Fixture Kaptan');
 assert.equal(await p1.getByRole('textbox',{name:'Oyuncu adın'}).getAttribute('readonly'),'');
 phase='create';await p1.getByRole('button',{name:'Oda oluştur',exact:true}).click();const code=await p1.getByLabel('Oda kodun',{exact:true}).innerText();
 await p2.getByRole('textbox',{name:'Oyuncu adın'}).fill('Fixture Forvet');
 phase='list';await p2.getByRole('button',{name:/Fixture Kaptan/}).waitFor({timeout:12000});
 await p2.getByRole('textbox',{name:'Oda kodu',exact:true}).fill(code);await p2.getByRole('button',{name:'Katıl',exact:true}).click();
 await p1.getByRole('button',{name:'Hazırım',exact:true}).click();await p2.getByRole('button',{name:'Hazırım',exact:true}).click();
 const start=p1.getByRole('button',{name:'Maçı başlat',exact:true});await start.waitFor();await p1.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent.includes('Maçı başlat')&&!b.disabled));
 phase='start';await start.click();checks.push('profile_name_guest_name_create_list_code_join_ready_host_start');console.log('PASS lobby and names');
 await Promise.all(pages.map(p=>p.getByRole('status').filter({hasText:/^Bağlı$/}).waitFor({timeout:30000})));
 await Promise.all(pages.map(p=>p.getByLabel('Kalan süre',{exact:true}).filter({hasText:'00:59'}).waitFor({timeout:15000})));
 if(controlsOnly){
  // Synthetic pagehide would also close the real SDK socket without an actual
  // navigation. Shared lifecycle handlers are covered in the bot fixture;
  // online transport uses a real offline/restore fault below instead.
  const host=await controlsRegression(p1,p1.context(),{lifecycle:false});
  const peer=await controlsRegression(p2,p2.context(),{side:1,lifecycle:false});
  const cdp=await p2.context().newCDPSession(p2),box=await p2.getByRole('button',{name:'Sağa',exact:true}).boundingBox();
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x+box.width/2,y:box.y+box.height/2,id:1}]});
  assert.equal(await p2.getByRole('button',{name:'Sağa',exact:true}).getAttribute('aria-pressed'),'true');
  await p2.context().setOffline(true);for(const socket of sockets)if([...socket.fixtureJoined.values()].some(s=>s.j.sub===g2))socket.terminate();
  await p2.waitForFunction(()=>document.querySelectorAll('[data-football-control][aria-pressed=true]').length===0);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await p2.context().setOffline(false);await Promise.all(pages.map(p=>p.getByRole('status').filter({hasText:/^Bağlı$/}).waitFor({timeout:35000})));
  for(const page of pages)assert.equal(await page.locator('[data-football-control][aria-pressed=true]').count(),0);
  assert.equal(metrics.economyRequests,0);assert.equal(metrics.externalRequests,0);assert.deepEqual(browserErrors,[]);
  console.log(JSON.stringify({environment:'real Chrome / isolated PostgreSQL + RLS test relay',host,peer,disconnectReconnectClearsHeldInputs:true,economyRequests:0,physicalIphoneGps:'TODO'}));
 }else if(entrySmoke){
  for(const page of pages){assert.equal(await page.getByRole('main',{name:'Online Kafa Topu',exact:true}).isVisible(),true);assert.equal(await page.getByRole('button',{name:'Şut',exact:true}).count(),1);assert.equal(await page.getByRole('main',{name:'Yerel Kafa Topu',exact:true}).count(),0);}
  assert.equal(metrics.externalRequests,0);assert.deepEqual(browserErrors,[]);
  console.log(JSON.stringify({environment:'isolated production entry',checks:['production_entry_to_online_lobby_to_match','one_control_set_per_phone','local_mode_removed'],externalRequests:0}));
 }else{
 phase='match';const matchAt=Date.now(),before=metrics.broadcasts;
 assert.equal(await p1.getByRole('button',{name:'Şut',exact:true}).count(),1);assert.equal(await p2.getByRole('button',{name:'Şut',exact:true}).count(),1);
 const touchSessions=await Promise.all(pages.map(p=>p.context().newCDPSession(p)));
 async function hold(page,cdp,labels){const points=[];for(let i=0;i<labels.length;i++){const box=await page.getByRole('button',{name:labels[i],exact:true}).boundingBox();points.push({x:box.x+box.width/2,y:box.y+box.height/2,id:i+1,radiusX:5,radiusY:5});}await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:points});}
 await hold(p2,touchSessions[1],['Sağa']);await p2.waitForTimeout(1200);await touchSessions[1].send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
 await hold(p1,touchSessions[0],['Sağa','Şut','Zıpla']);
 let goalSeen=false,lastControl=Date.now(),jumping=true;
 while(Date.now()-matchAt<155000){
  if(await p1.getByLabel('Maç sonucu',{exact:true}).isVisible()&&await p2.getByLabel('Maç sonucu',{exact:true}).isVisible())break;
  if(Number(await p1.getByLabel('Nane skoru',{exact:true}).innerText())+Number(await p1.getByLabel('Mercan skoru',{exact:true}).innerText())>0)goalSeen=true;
  const delay=await p2.getByLabel('Bağlantı gecikmesi',{exact:true}).textContent().catch(()=>null);if(delay)metrics.rtts.push(parseInt(delay));
  if(Date.now()-lastControl>2200){await touchSessions[0].send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await p1.waitForTimeout(45);jumping=!jumping;await hold(p1,touchSessions[0],jumping?['Sağa','Şut','Zıpla']:['Sağa','Şut']);lastControl=Date.now();}
  await new Promise(ok=>setTimeout(ok,400));
 }
 await touchSessions[0].send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
 assert.equal(await p1.getByLabel('Maç sonucu',{exact:true}).isVisible(),true);assert.equal(await p2.getByLabel('Maç sonucu',{exact:true}).isVisible(),true);assert.equal(goalSeen,true);
 const scores=await Promise.all(pages.map(async p=>[await p.getByLabel('Nane skoru',{exact:true}).innerText(),await p.getByLabel('Mercan skoru',{exact:true}).innerText()]));assert.deepEqual(scores[0],scores[1]);
 assert.ok(metrics.renewals>=2);checks.push('two_independent_Chrome_full_match_goals_score_sync_45s_ticket_renewal');console.log('PASS full match, score sync and renewal');
 const wallSeconds=(Date.now()-matchAt)/1000,broadcastsPerSecond=(metrics.broadcasts-before)/wallSeconds;
 await p1.screenshot({path:path.join(root,'match-result.png')});
 await p1.getByRole('button',{name:'Rövanş',exact:true}).click();await p2.getByRole('button',{name:'Rövanş',exact:true}).click();
 await Promise.all(pages.map(p=>p.getByLabel('Kalan süre',{exact:true}).filter({hasText:'00:59'}).waitFor({timeout:18000})));
 assert.equal(await p1.getByLabel('Nane skoru',{exact:true}).innerText(),'0');assert.equal(await p2.getByLabel('Nane skoru',{exact:true}).innerText(),'0');checks.push('two_sided_rematch_new_round');
 phase='reconnect';await p2.context().setOffline(true);for(const socket of sockets)if([...socket.fixtureJoined.values()].some(s=>s.j.sub===g2))socket.terminate();await new Promise(ok=>setTimeout(ok,2500));
 const frozen=await p1.getByLabel('Kalan süre',{exact:true}).innerText();await new Promise(ok=>setTimeout(ok,1500));assert.equal(await p1.getByLabel('Kalan süre',{exact:true}).innerText(),frozen);
 await p2.context().setOffline(false);await Promise.all(pages.map(p=>p.getByRole('status').filter({hasText:/^Bağlı$/}).waitFor({timeout:35000})));checks.push('disconnect_freezes_match_and_reconnect_resumes');console.log('PASS reconnect');
 const cross=await p2.request.post(origin+'/api/headfootball/rooms',{headers:{origin},data:{tenant:'fixture_other',action:'list'}});assert.equal(cross.status(),403);checks.push('cross_tenant_denied_in_browser');
 const currentRoom=json('select to_jsonb(r) from public.headfootball_rooms r where status=\'playing\'');
 async function rogue(token,suffix,publish){return new Promise(resolve=>{const socket=new WebSocket(apiOrigin.replace('http:','ws:')+'/realtime/v1/websocket');let ref=1;const topic='realtime:hf:'+currentRoom.id+':'+currentRoom.epoch+':'+suffix;const timer=setTimeout(()=>{socket.close();resolve('timeout');},5000);
  socket.on('open',()=>socket.send(JSON.stringify(['1',String(ref),topic,'phx_join',{access_token:token,config:{private:true}}])));
  socket.on('message',raw=>{const f=JSON.parse(raw);if(f[3]!=='phx_reply')return;if(f[4].status==='error'){clearTimeout(timer);socket.close();resolve('denied');}else if(publish&&ref===1){ref++;socket.send(JSON.stringify(['1',String(ref),topic,'broadcast',{event:'snapshot',payload:{scores:[999,0]}}]));}else if(!publish){clearTimeout(timer);socket.close();resolve('joined');}});
 });}
 assert.equal(await rogue(tickets.get(g2),'state',true),'denied');assert.equal(await rogue(firstTickets.get(g2),'state',false),'denied');checks.push('peer_cannot_publish_host_state_and_old_ticket_cannot_rejoin');
 await p1.getByRole('button',{name:'Odadan ayrıl',exact:true}).first().click();await p1.getByRole('button',{name:'Oda oluştur',exact:true}).waitFor();
 assert.equal(sql('select count(*) from public.headfootball_rooms where status<>\'closed\''),'0');checks.push('leave_closes_room_and_releases_slots');
 assert.equal(metrics.economyRequests,0);assert.equal(metrics.externalRequests,0);assert.deepEqual(browserErrors,[]);assert.ok(broadcastsPerSecond<=16.5);
 metrics.rtts.sort((a,b)=>a-b);const percentile=p=>metrics.rtts[Math.min(metrics.rtts.length-1,Math.floor(metrics.rtts.length*p))]??null;
 console.log(JSON.stringify({environment:'isolated PostgreSQL + Phoenix/RLS test relay',managedSupabaseTest:false,checks,wallSeconds:Math.round(wallSeconds),broadcastsPerSecond:Number(broadcastsPerSecond.toFixed(2)),roundTripP50Ms:percentile(.5),roundTripP95Ms:percentile(.95),metrics:{...metrics,rtts:undefined},physicalPhoneGps:'TODO'}));
 }
}catch(e){fs.writeFileSync(path.join(root,'next-test.log'),nextLog);console.error(JSON.stringify({phase,checks,metrics:{...metrics,rtts:undefined},relayEvents,browserErrors,ui:await Promise.all(pages.map(p=>p.locator('body').innerText().then(t=>t.slice(0,600)).catch(()=>''))),error:e.message.split('\n')[0],actual:e.actual,expected:e.expected,at:e.stack?.split('\n').find(l=>l.includes('headfootball-online.browser'))}));process.exitCode=1;}
finally{
 for(const b of browsers)await b.close().catch(()=>{});
 for(const ws of sockets)ws.terminate();if(wss)wss.close();if(server)server.close();if(nextProcess)spawnSync('taskkill.exe',['/PID',String(nextProcess.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
 if(database)binary('pg_ctl',['-D',data,'-m','fast','-w','stop']);
}
