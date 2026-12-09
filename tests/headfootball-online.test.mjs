import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
function load(file,deps={},extras={}){
 const{outputText}=ts.transpileModule(fs.readFileSync(new URL('../'+file,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
 const exports={};vm.runInNewContext(outputText,{exports,Response,URL,...extras,require(n){assert.ok(n in deps,n);return deps[n];}});return exports;
}
const physics=load('lib/headFootballPhysics.ts'),wire=load('lib/headFootballRealtime.ts',{'@/lib/headFootballPhysics':physics});
const interpolation=load('lib/headFootballInterpolation.ts');
test('interpolation smooths positions, clamps extrapolation and does not mutate host state',()=>{
 const from=physics.startFootballMatch(),to=physics.startFootballMatch();from.phase='playing';to.phase='playing';to.ball.x+=100;to.players[1].x-=100;
 const original=JSON.stringify(to),mid=interpolation.interpolateFootball(from,to,.5);
 assert.equal(mid.ball.x,550);assert.equal(mid.players[1].x,690);assert.equal(JSON.stringify(to),original);
 assert.equal(interpolation.interpolateFootball(from,to,9).ball.x,to.ball.x);
});
test('goal/score/phase changes snap immediately rather than interpolating a fake intermediate result',()=>{
 const a=physics.startFootballMatch(),b=physics.startFootballMatch();b.scores[0]=1;b.phase='goal';b.ball.x=970;
 assert.equal(interpolation.interpolateFootball(a,b,.1),b);
});
function fixture(){
 let now=100000,fail=false,deny=false,options;const timers=[],auth=[],events=[],sent=[];
 class Clock extends Date{static now(){return now;}}
 const room={id:'room',epoch:'epoch',round:1,side:1};
 const client={realtime:{async setAuth(t){auth.push(t);},disconnect(){events.push('disconnect');}},channel(){const c={state:'joined',on(){return c;},subscribe(fn){fn('SUBSCRIBED');return c;},async send(x){sent.push(x);}};return c;},async removeChannel(){}};
 const {FootballTransport}=load('lib/headFootballTransport.ts',{'@supabase/supabase-js':{createClient:(_url,_key,o)=>{options=o;return client;}},'@/lib/supabase/env':{getSupabasePublicEnv:()=>({url:'http://fixture',key:'fixture'})},'@/lib/headFootballRealtime':wire},{Date:Clock,
  setTimeout(fn,ms){const t={fn,ms,active:true};timers.push(t);return t;},clearTimeout(t){t.active=false;},
  async fetch(){if(fail)throw Error('network-failed');if(deny)return Response.json({ok:false,reason:'football-verification-required'},{status:403});return Response.json({ok:true,room,token:'fixture-ticket',expiresAt:new Date(now+45000).toISOString()});}});
 const transport=new FootballTransport('fixture',room,{state(){},input(){},connection(ok,reason){events.push({ok,reason});}});
 return{transport,auth,events,sent,timers,token:()=>options.accessToken(),setTime(v){now=v;},setFailure(v){fail=v;},setDenied(v){deny=v;},advance:()=>new Promise(ok=>setImmediate(ok))};
}
test('transient renewal failure retries within valid lease and successful renewal replaces hard expiry',async()=>{
 const f=fixture();await f.transport.connect();assert.equal(f.auth.length,1);const expiry=f.timers.find(t=>t.ms===45000),renew=f.timers.find(t=>t.ms===25000);
 f.setTime(125000);f.setFailure(true);await renew.fn();await f.advance();assert.equal(expiry.active,true);assert.ok(!f.events.includes('disconnect'));
 const retry=f.timers.find(t=>t.ms===2000);assert.ok(retry);f.setTime(127000);f.setFailure(false);await retry.fn();await f.advance();assert.equal(f.auth.length,2);assert.equal(expiry.active,false);await f.transport.close();
});
test('expiry and authoritative verification denial close transport; controls cannot be sent afterwards',async()=>{
 const expired=fixture();await expired.transport.connect();expired.setTime(146000);await expired.timers.find(t=>t.ms===45000).fn();await expired.advance();await expired.transport.sendInput(physics.idleControls());assert.equal(expired.sent.length,0);assert.ok(expired.events.includes('disconnect'));
 const denied=fixture();await denied.transport.connect();denied.setDenied(true);await denied.timers.find(t=>t.ms===25000).fn();await denied.advance();assert.ok(denied.events.includes('disconnect'));
});
test('dedicated token provider survives SDK reconnect without falling back to merchant or anonymous project key',async()=>{
 const f=fixture();assert.equal(await f.token(),null);await f.transport.connect();assert.equal(await f.token(),'fixture-ticket');
 await f.timers.find(t=>t.ms===25000).fn();await f.advance();assert.equal(await f.token(),f.auth.at(-1));
 await f.transport.close();assert.equal(await f.token(),null);
});
