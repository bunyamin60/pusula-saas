import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as nodeCrypto from "node:crypto";

function load(file,dependencies={}) {
  const {outputText}=ts.transpileModule(fs.readFileSync(new URL(`../${file}`,import.meta.url),"utf8"),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
  const exports={};vm.runInNewContext(outputText,{exports,Response,URL,process:{env:{ECONOMY_COOKIE_SECRET:"fixture-only-secret"}},require(name){
    if(!(name in dependencies))throw Error(`Unexpected dependency ${name}`);return dependencies[name];
  }});return exports;
}
const codes=load("lib/loyaltyCode.ts"),contract=load("lib/loyaltyRewards.ts",{"@/lib/loyaltyCode":codes});
const cryptoServer=load("lib/loyaltyCodeServer.ts",{"server-only":{},"node:crypto":nodeCrypto,"@/lib/loyaltyCode":codes});
const member="11111111-1111-4111-8111-111111111111",reward="22222222-2222-4222-8222-222222222222",key="33333333-3333-4333-8333-333333333333";
const guest="44444444-4444-4444-8444-444444444444",code="012345";
const redemption={customerCode:code,rewardId:reward,idempotencyKey:key,redemptionReference:"Use 1",ownerConfirmed:true};
const campaign={stampGoal:5,rewardDescription:"Gift",campaignModel:"PER_ITEM",ownerConfirmed:true};
const rights={ok:true,venueSlug:"venue_a",availableRewardsCount:1,availableRewards:[{rewardId:reward,stampGoal:5,
  rewardDescription:"Old gift",campaignModel:"PER_ITEM",earnedAt:"2026-11-24T12:00:00Z"}]};
function fixture(options={}) {
  const calls=[];let authReads=0;
  const client={auth:{async getClaims(){authReads++;return{data:options.anonymous?null:{claims:{sub:"owner-a"}},error:null};}},
    from(table){const filters={};let selected;const q={select(s){selected=s;return q;},eq(k,v){filters[k]=v;return q;},async maybeSingle(){
      if(table==="venues")return{data:filters.slug==="venue_a"&&!options.inactive?{id:"venue-a",slug:"venue_a",name:"A",is_active:true}:null,error:null};
      assert.equal(table,"venue_members");assert.equal(filters.venue_id,"venue-a");assert.equal(filters.user_id,"owner-a");
      if(selected==="role")return{data:options.customer?null:{role:options.role??"owner"},error:null};
      assert.equal(selected,"id");assert.equal(filters.role,"owner");return{data:options.revoked?null:{id:member},error:null};
    }};return q;},
    async rpc(name,args){calls.push({name,args});if(options.error)return{data:null,error:options.error};
      if(name==="redeem_loyalty_reward_with_code"){
        assert.equal(args.p_venue_member_id,member);assert.equal(args.p_code_hash,cryptoServer.hashLoyaltyCode(code,"venue_a"));
        assert.equal(args.p_reward_id,reward);assert.equal(args.p_idempotency_key,key);assert.equal(args.p_redemption_reference,"redemption:"+key);
        assert.deepEqual(Object.keys(args).sort(),["p_venue_member_id","p_code_hash","p_reward_id","p_idempotency_key","p_redemption_reference"].sort());
        return{data:{ok:true,duplicate:options.duplicate??false,rewardId:reward,stampCost:5,rewardDescription:"Old gift"},error:null};
      }
      if(name==="set_owner_loyalty_campaign"){
        assert.equal(args.p_venue_member_id,member);assert.ok([5,8,10].includes(args.p_stamp_goal));
        assert.deepEqual(Object.keys(args).sort(),["p_venue_member_id","p_stamp_goal","p_reward_description","p_campaign_model"].sort());
        return{data:{ok:true,stampGoal:args.p_stamp_goal},error:null};
      }
      assert.equal(name,"read_guest_loyalty_rewards");assert.equal(args.p_guest_id,guest);assert.equal(args.p_player_session_id,options.session?"verified-player-session":null);
      assert.deepEqual(Object.keys(args).sort(),["p_guest_id","p_player_session_id"]);return{data:options.data??rights,error:null};
    }};
  const sanitizeTenantId=s=>typeof s==="string"&&/^[a-z0-9_]+$/.test(s)?s:null;
  const merchant=load("lib/merchantAuth.ts",{"@/lib/supabase/server":{createServerSupabaseClient:async()=>client}});
  const common=load("lib/merchantLoyaltyServer.ts",{"server-only":{},"@/lib/merchantAuth":merchant,
    "@/lib/supabase/server":{createServerSupabaseClient:async()=>client},"@/lib/tenant":{sanitizeTenantId}});
  const deps={"@/lib/loyaltyRewards":contract,"@/lib/loyaltyCodeServer":cryptoServer,"@/lib/merchantLoyaltyServer":common};
  const use=load("app/api/merchant/loyalty/rewards/redeem/route.ts",deps),settings=load("app/api/merchant/loyalty/campaign/route.ts",deps);
  const read=load("app/api/guest/loyalty/rewards/route.ts",{...deps,
    "@/lib/deviceCookie":{resolveDevice:async()=>({id:guest,fresh:options.unsigned??false})},
    "@/lib/playerAccountServer":{resolvePlayerSession:async(_r,g)=>{assert.equal(g,guest);return options.session?{sessionId:"verified-player-session"}:null;}},
    "@/lib/supabaseAdmin":{getSupabaseAdmin:()=>client},"@/lib/tenant":{sanitizeTenantId}});
  return{calls,get authReads(){return authReads;},write(body=redemption,init={}){
    const config=init.campaign??false,headers={Origin:"http://localhost:3012","Content-Type":"application/json",...init.headers};
    for(const k of Object.keys(headers))if(headers[k]===null)delete headers[k];
    const req=new Request(`http://localhost:3012/api/merchant/loyalty/test?venue=${init.venue??"venue_a"}`,{
      method:config?"PATCH":"POST",headers,body:init.raw??JSON.stringify(body)});
    return config?settings.PATCH(req):use.POST(req);
  },read(query="tenant=venue_a",headers={}){return read.GET(new Request(`http://localhost/api/guest/loyalty/rewards?${query}`,{headers}));}};
}
test("owner redemption uses server membership and code hash, with immutable reward terms returned",async()=>{
  const f=fixture(),res=await f.write();assert.equal(res.status,200);assert.equal(res.headers.get("cache-control"),"private, no-store");
  const data=await res.json();assert.equal(data.stampCost,5);assert.equal(data.rewardDescription,"Old gift");assert.equal(f.calls.length,1);
});
for(const goal of [5,8,10])test(`owner can choose target ${goal}, with no fixed-eight assumption`,async()=>{
  const f=fixture(),res=await f.write({...campaign,stampGoal:goal},{campaign:true});assert.equal(res.status,200);assert.equal((await res.json()).stampGoal,goal);
});
for(const [options,status]of [[{anonymous:true},401],[{customer:true},403],[{role:"manager"},403],[{role:"staff"},403],[{revoked:true},403],[{inactive:true},403]]) {
  for(const isCampaign of [false,true])test(`owner-only ${isCampaign?"campaign":"redemption"}: ${JSON.stringify(options)}`,async()=>{
    const f=fixture(options);assert.equal((await f.write(isCampaign?campaign:redemption,{campaign:isCampaign})).status,status);assert.equal(f.calls.length,0);
  });
}
for(const field of ["playerAccountId","venueId","actorUserId","stampCost","stampGoal","rewardDescription","package"])test(`redemption cannot accept client authority/terms: ${field}`,async()=>{
  const f=fixture();assert.equal((await f.write({...redemption,[field]:"forged"})).status,400);assert.equal(f.calls.length,0);
});
for(const patch of [{ownerConfirmed:false},{ownerConfirmed:undefined},{customerCode:"bad"},{rewardId:"bad"},{idempotencyKey:undefined},
  {redemptionReference:" "},{redemptionReference:"x".repeat(121)}])test(`redemption requires code, explicit approval, UUID/key/reference: ${JSON.stringify(patch)}`,async()=>{
  const f=fixture();assert.equal((await f.write({...redemption,...patch})).status,400);assert.equal(f.calls.length,0);
});
for(const patch of [{stampGoal:0},{stampGoal:31},{stampGoal:"8"},{stampGoal:5.5},{rewardDescription:" "},{campaignModel:"OTHER"},
  {ownerConfirmed:false},{venueId:"other"},{package:"games"}])test(`campaign validation: ${JSON.stringify(patch)}`,async()=>{
  const f=fixture();assert.equal((await f.write({...campaign,...patch},{campaign:true})).status,400);assert.equal(f.calls.length,0);
});
for(const isCampaign of [false,true])test(`${isCampaign?"campaign":"redemption"} rejects cross-origin, missing origin and another venue before writes`,async()=>{
  for(const origin of ["https://other.example",null,"null"]){const f=fixture();assert.equal((await f.write(isCampaign?campaign:redemption,{campaign:isCampaign,headers:{Origin:origin}})).status,403);assert.equal(f.authReads,0);assert.equal(f.calls.length,0);}
  const f=fixture();assert.equal((await f.write(isCampaign?campaign:redemption,{campaign:isCampaign,venue:"venue_b"})).status,403);assert.equal(f.calls.length,0);
});
for(const [message,status]of [["loyalty-reward-already-used",409],["loyalty-idempotency-conflict",409],["loyalty-redemption-conflict",409],
  ["loyalty-reward-not-found",404],["loyalty-self-redemption-forbidden",403],["loyalty-module-disabled",403],["loyalty-code-invalid",400]])test(`atomic DB denial is preserved: ${message}`,async()=>{
  const response=await fixture({error:{code:"P0001",message}}).write();assert.equal(response.status,status);assert.equal((await response.json()).reason,message);
});
test("duplicate redemption never retries or generates a new request/key in the API",async()=>{
  const f=fixture({duplicate:true}),response=await f.write();assert.equal(response.status,200);assert.equal((await response.json()).duplicate,true);assert.equal(f.calls.length,1);
});
test("pending migrations and SQL conflicts do not fall back or expose database errors",async()=>{
  for(const [code,status]of [["PGRST202",503],["42P01",503],["40P01",409],["XX000",500]]){
    const f=fixture({error:{code,message:"private SQL details"}}),res=await f.write();assert.equal(res.status,status);assert.doesNotMatch(await res.text(),/private SQL/);assert.equal(f.calls.length,1);
  }
});
for(const session of [false,true])test(`customer reads own earned rights with cookie/player-session context: ${session}`,async()=>{
  const f=fixture({session}),res=await f.read();assert.equal(res.status,200);const data=await res.json();assert.equal(data.availableRewardsCount,1);
  assert.equal(data.availableRewards[0].stampGoal,5);assert.equal(data.hasMore,false);assert.equal(res.headers.get("cache-control"),"private, no-store");
});
test("genuine zero earned rights is empty, but DB/auth/tenant errors never become zero",async()=>{
  const empty=await fixture({data:{...rights,availableRewardsCount:0,availableRewards:[]}}).read();assert.equal(empty.status,200);assert.equal((await empty.json()).availableRewardsCount,0);
  const unsigned=fixture({unsigned:true});assert.equal((await unsigned.read()).status,401);assert.equal(unsigned.calls.length,0);
  assert.equal((await fixture().read("tenant=venue_b")).status,403);
  assert.equal((await fixture().read("tenant=venue_a&playerAccountId=other")).status,400);
  assert.equal((await fixture().read(undefined,{Origin:"https://other.example"})).status,403);
  for(const error of [{code:"PGRST202"},{code:"08006"},{code:"P0001",message:"loyalty-player-session-required"}]){
    const res=await fixture({error}).read();assert.ok([403,503].includes(res.status));assert.equal((await res.json()).availableRewardsCount,undefined);
  }
});
test("bounded reward projection exposes earned conditions, no account IDs or unlimited history",async()=>{
  const data={...rights,player_account_id:"private",availableRewardsCount:70,availableRewards:[{...rights.availableRewards[0],player_account_id:"private"}]};
  const res=await fixture({data}).read();assert.equal(res.status,200);const value=await res.json();assert.equal(value.hasMore,true);assert.doesNotMatch(JSON.stringify(value),/private/);
  for(const bad of [{...rights,availableRewardsCount:-1},{...rights,availableRewardsCount:0},{...rights,availableRewards:[{...rights.availableRewards[0],stampGoal:0}]}]){
    assert.equal((await fixture({data:bad}).read()).status,503);
  }
});
