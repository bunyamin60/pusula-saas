import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as crypto from "node:crypto";

function load(file,deps={}) {
 const {outputText}=ts.transpileModule(fs.readFileSync(new URL("../"+file,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
 const exports={};vm.runInNewContext(outputText,{exports,Response,Request,URL,fetch,require(name){assert.ok(name in deps,"Unexpected dependency: "+name);return deps[name];}});return exports;
}
const contract=load("lib/weeklyPrizes.ts");
const gameRewards=load("lib/gameRewards.ts");
const cashier=load("lib/cashier.ts");
const uuid="11111111-1111-4111-8111-111111111111", code="a".repeat(32);
function fixture(options={}) {
 const calls=[];const client={from(){const q={select(){return q;},eq(){return q;},async maybeSingle(){return{data:{id:"trusted-member"},error:null};}};return q;},
 async rpc(name,args){calls.push({name,args});return{data:options.empty?null:{ok:true},error:options.error??null};}};
 const server=load("lib/weeklyPrizesServer.ts",{"server-only":{},"node:crypto":crypto,
 "@/lib/merchantAuth":{getMerchantAuthState:async slug=>({status:options.auth??(slug==="test"?"authorized":"unauthorized"),access:{userId:"real-owner",venue:{id:"trusted-venue"}}})},
 "@/lib/supabase/server":{createServerSupabaseClient:async()=>client},"@/lib/tenant":{sanitizeTenantId:v=>v&&/^[a-z_]+$/.test(v)?v:null}});
 const merchant=load("app/api/merchant/weekly-prizes/route.ts",{"@/lib/weeklyPrizes":contract,"@/lib/weeklyPrizesServer":server});
 const gameSettings=load("app/api/merchant/game-rewards/route.ts",{"@/lib/gameRewards":gameRewards,"@/lib/weeklyPrizesServer":server});
 const cashierRoute=load("app/api/merchant/cashier/route.ts",{
  "@/lib/cashier":cashier,
  "@/lib/loyaltyCodeServer":{hashLoyaltyCode:(code,venue)=>{assert.match(code,/^\d{6}$/);assert.equal(venue,"test");return "fixture-hmac";}},
  "@/lib/merchantLoyaltyServer":{
   requireLoyaltyWrite:server.requireWeeklyWrite,weeklyJSON:server.weeklyJSON,loyaltyJSON:server.weeklyJSON,
   LoyaltyError:server.WeeklyError,loyaltyFailure:server.weeklyFailure,
   assertLoyaltyResult:data=>{if(!data?.ok)throw new server.WeeklyError("loyalty-code-used",409);},
   merchantLoyaltyContext:async req=>({...await server.weeklyOwnerContext(req),venueSlug:"test"}),
  },
 });
 const guest=load("app/api/guest/weekly-prizes/route.ts",{"node:crypto":crypto,"@/lib/weeklyPrizesServer":server,
 "@/lib/deviceCookie":{resolveDevice:async()=>({id:"cookie-guest",fresh:options.fresh??false})},
 "@/lib/playerAccountServer":{resolvePlayerSession:async()=>({sessionId:"cookie-player-session"})},
 "@/lib/supabaseAdmin":{getSupabaseAdmin:()=>client},"@/lib/guestSessionServer":{isUuid:v=>v===uuid}});
 const req=(body,origin="http://localhost:3010",venue="test")=>new Request("http://localhost:3010/api/merchant/weekly-prizes?venue="+venue,{method:body?"POST":"GET",headers:body?{"Content-Type":"application/json",Origin:origin}:{},body:body?JSON.stringify(body):undefined});
 return{calls,server,merchant,guest,req,gameSettings,cashierRoute};
}
const settings={action:"settings",enabled:true,prizeKind:"product",discountPercent:null,description:"Coffee"};
test("owner settings use authenticated membership, no venue/account authority in payload",async()=>{
 const f=fixture();assert.equal((await f.merchant.POST(f.req(settings))).status,200);
 assert.deepEqual({...f.calls[0].args},{p_member:"trusted-member",p_enabled:true,p_kind:"product",p_discount:null,p_description:"Coffee"});
});
test("strict input rejects spoofed venue, account, winner, LP, current week and extra trust fields",async()=>{
 for(const key of ["venueId","playerAccountId","winner","weekStart","trusted","leaguePoints"]){const f=fixture();assert.equal((await f.merchant.POST(f.req({...settings,[key]:uuid}))).status,400);assert.equal(f.calls.length,0);}
});
test("discount boundaries and missing terms",()=>{
 for(const discountPercent of [0,101,2.5,"10",null])assert.equal(contract.parseWeeklyAction({...settings,prizeKind:"discount",discountPercent}),null);
 for(const discountPercent of [1,100])assert.ok(contract.parseWeeklyAction({...settings,prizeKind:"discount",discountPercent}));
 assert.equal(contract.parseWeeklyAction({...settings,description:" "}),null);
});
test("anonymous, manager, foreign owner denied before RPC",async()=>{
 for(const auth of ["unauthenticated","unauthorized"]){const f=fixture({auth});assert.equal((await f.merchant.GET(f.req())).status,auth==="unauthenticated"?401:403);assert.equal(f.calls.length,0);}
 const f=fixture();assert.equal((await f.merchant.POST(f.req(settings,undefined,"foreign"))).status,403);
});
test("cross-origin/missing Origin writes rejected",async()=>{
 const f=fixture();assert.equal((await f.merchant.POST(f.req(settings,"https://evil.example"))).status,403);
 const req=f.req(settings);req.headers.delete("origin");assert.equal((await f.merchant.POST(req)).status,403);assert.equal(f.calls.length,0);
});
test("cashier only sends hashed capability + server member; no arbitrary reward or player selector",async()=>{
 const f=fixture();assert.equal((await f.merchant.POST(f.req({action:"redeem",code,idempotencyKey:uuid}))).status,200);
 assert.equal(f.calls[0].name,"redeem_weekly_prize_code");assert.equal(f.calls[0].args.p_hash,f.server.hashWeeklyCode(code));
 assert.equal(f.calls[0].args.p_member,"trusted-member");assert.equal(f.calls[0].args.p_key,uuid);
 assert.equal((await f.merchant.POST(f.req({action:"preview",code,prizeId:uuid}))).status,400);
});
test("customer reads identity only from signed guest and isolated player session",async()=>{
 const f=fixture();const r=await f.guest.GET(f.req());assert.equal(r.status,200);assert.equal(r.headers.get("cache-control"),"private, no-store");
 assert.deepEqual({...f.calls[0].args},{p_guest:"cookie-guest",p_player_session:"cookie-player-session"});
});
test("customer code has 128-bit server randomness and only a hash reaches DB",async()=>{
 const f=fixture();const r=await f.guest.POST(f.req({prizeId:uuid}));const body=await r.json();assert.equal(r.status,200);assert.match(body.code,/^[0-9a-f]{32}$/);
 assert.equal(f.calls[0].args.p_hash,f.server.hashWeeklyCode(body.code));assert.equal(f.calls[0].args.p_prize,uuid);
 assert.equal(body.playerAccountId,undefined);
});
test("unsigned guest and forged customer identity rejected",async()=>{
 const f=fixture({fresh:true});assert.equal((await f.guest.GET(f.req())).status,401);assert.equal(f.calls.length,0);
 for(const key of ["guestId","venueId","playerAccountId","expiresAt"]){const f=fixture();assert.equal((await f.guest.POST(f.req({prizeId:uuid,[key]:uuid}))).status,400);assert.equal(f.calls.length,0);}
});
test("missing schema, disabled games, expired code, replay fail closed",async()=>{
 for(const [error,status] of [[{code:"PGRST202"},503],[{code:"P0001",message:"weekly-games-required"},403],[{code:"P0001",message:"weekly-invalid-code"},400],[{code:"P0001",message:"weekly-prize-used"},409]]) {
  const f=fixture({error});assert.equal((await f.merchant.POST(f.req({action:"redeem",code,idempotencyKey:uuid}))).status,status);
 }
 const f=fixture({empty:true});assert.equal((await f.guest.GET(f.req())).status,503);
});
test("component integration keeps loyalty separate and explicit cashier confirmation",()=>{
 const panel=fs.readFileSync(new URL("../components/WeeklyPrizePanel.tsx",import.meta.url),"utf8");
 const settings=fs.readFileSync(new URL("../components/MerchantGameRewards.tsx",import.meta.url),"utf8");
 assert.match(panel,/Ödülü kullandır ve onayla/);assert.match(settings,/Sonraki hafta için kaydet/);assert.match(panel,/pending.current\?\?=/);
 assert.doesNotMatch(panel,/\/api\/.*loyalty|\/api\/economy/);
});

// Pending manual acceptance on DEV: use real physical venue GPS, complete a
// trusted Quiz, wait for the weekly close, then confirm prize issuance, owner
// redemption and replay rejection. No mocked GPS or seeded reward counts as
// this acceptance test. Passing isolated tests does not establish full readiness.
test.todo("MANUAL DEV: real GPS + trusted Quiz -> weekly close -> earned prize -> owner redemption -> replay rejected");

const flexibleTerms = {scope:"quiz", enabled:true, prizeKind:"discount", discountPercent:15, description:"Drinks",
  targetMinutes:null, validDays:7, totalQuota:12, perPlayerLimit:1};
test("flexible rewards resolve owner membership on the server and validate the full payload",async()=>{
 const f=fixture();
 assert.equal((await f.gameSettings.POST(f.req(flexibleTerms))).status,200);
 assert.deepEqual({...f.calls[0].args},{p_member:"trusted-member",p_scope:"quiz",p_enabled:true,p_kind:"discount",
   p_discount:15,p_description:"Drinks",p_target_minutes:null,p_valid_days:7,p_total_quota:12,p_per_player_limit:1});
 for (const body of [{...flexibleTerms,venueId:uuid},{...flexibleTerms,scope:"unknown"},{...flexibleTerms,totalQuota:0},
   {...flexibleTerms,validDays:366},{...flexibleTerms,scope:"play",targetMinutes:46},{...flexibleTerms,perPlayerLimit:1.5}]) {
   assert.equal((await f.gameSettings.POST(f.req(body))).status,400);
 }
 assert.equal(f.calls.length,1);
});
test("flexible reward settings reject anonymous, cross-tenant and cross-origin access",async()=>{
 const anonymous=fixture({auth:"unauthenticated"});
 assert.equal((await anonymous.gameSettings.GET(anonymous.req())).status,401);
 const f=fixture();
 assert.equal((await f.gameSettings.POST(f.req(flexibleTerms,undefined,"foreign"))).status,403);
 assert.equal((await f.gameSettings.POST(f.req(flexibleTerms,"https://evil.example"))).status,403);
 assert.equal(f.calls.length,0);
});
test.todo("MANUAL DEV: real GPS and sufficient play time -> managed ikram and Damak Pusulası -> one owner redemption");

test("unified cashier uses only server owner context and a scoped hash for every action",async()=>{
 const f=fixture(),code="012345",common={code,matchId:uuid,idempotencyKey:uuid};
 for(const body of [{action:"preview",code},{action:"stamp",...common,quantity:3,campaignModel:"PER_ITEM"},
  {action:"loyalty-reward",...common,rewardId:uuid},{action:"game-reward",...common,rewardId:uuid}]){
  assert.equal((await f.cashierRoute.POST(f.req(body))).status,200);
  const {name,args}=f.calls.at(-1);
  assert.equal(name,"process_cashier_customer_code");assert.equal(args.p_member,"trusted-member");
  assert.equal(args.p_hash,"fixture-hmac");assert.equal(args.p_action,body.action);assert.equal(args.p_match,body.matchId??null);
  assert.equal(args.p_reward,body.rewardId??null);assert.equal(args.p_count,body.quantity??null);
 }
});
test("unified cashier rejects malformed codes, spoofed identities, missing match IDs and invalid quantities",async()=>{
 const f=fixture(),base={action:"preview",code:"012345"};
 for(const body of [{...base,code:"12345"},{...base,code:"1234567"},{...base,venueId:uuid},{...base,playerAccountId:uuid},
  {...base,action:"stamp",idempotencyKey:uuid,quantity:1,campaignModel:"PER_ITEM"},
  {...base,action:"stamp",matchId:uuid,idempotencyKey:uuid,quantity:21,campaignModel:"PER_ITEM"}]){
  assert.equal((await f.cashierRoute.POST(f.req(body))).status,400);
 }
 assert.equal(f.calls.length,0);
});
test("unified cashier rejects anonymous, foreign and cross-origin requests before ledger RPC",async()=>{
 const body={action:"preview",code:"000123"},f=fixture(),anonymous=fixture({auth:"unauthenticated"});
 assert.equal((await anonymous.cashierRoute.POST(anonymous.req(body))).status,401);
 assert.equal((await f.cashierRoute.POST(f.req(body,undefined,"foreign"))).status,403);
 assert.equal((await f.cashierRoute.POST(f.req(body,"https://evil.example"))).status,403);
 assert.equal(f.calls.length,0);assert.equal(anonymous.calls.length,0);
});
test.todo("unified cashier MANUAL DEV: physical GPS -> earned game or play prize -> six-digit code -> owner confirmation and replay rejection");
