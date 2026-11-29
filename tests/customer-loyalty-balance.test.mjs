import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { Coffee, Gift } from "lucide-react";

function load(file, dependencies = {}, globals = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, Response, URL, crypto, AbortController, ...globals, require(name) {
    if (name === "react/jsx-runtime") return jsx;
    if (!(name in dependencies)) throw Error(`Unexpected dependency ${name}`);
    return dependencies[name];
  } });
  return exports;
}
const codeContract=load("lib/loyaltyCode.ts");const rewardsContract=load("lib/loyaltyRewards.ts",{"@/lib/loyaltyCode":codeContract});
const contract=load("lib/customerLoyalty.ts",{"@/lib/loyaltyRewards":rewardsContract});
const common = load("lib/merchantLoyaltyServer.ts", {
  "server-only": {}, "@/lib/merchantAuth": {}, "@/lib/supabase/server": {}, "@/lib/tenant": {},
});
const card = { availableRewardsCount:0,availableRewards:[],hasMore:false, venueSlug: "venue_a", venueName: "Venue A", stampCount: 4, hasAccount: true,
  stampGoal: 6, rewardDescription: "Bir kahve", campaignModel: "PER_ITEM", checkedAt: "2026-11-24T12:00:00Z" };
const guest = "11111111-1111-4111-8111-111111111111";
function fixture(options = {}) {
  const calls = [];
  const client = { async rpc(name, args) {
    calls.push({ name, args }); assert.equal(name, "read_guest_loyalty_card"); assert.equal(args.p_guest_id, guest);
    assert.equal(Object.keys(args).sort().join(","), "p_guest_id,p_player_session_id");
    assert.equal(args.p_player_session_id, options.session ? "server-verified-session" : null);
    if (options.connectionError) throw Error("private connection details");
    return { error: options.error ?? null, data: options.data === undefined ? { ok: true, ...card } : options.data };
  } };
  const service = load("lib/customerLoyaltyServer.ts", {
    "server-only": {}, "@/lib/customerLoyalty": contract,
    "@/lib/supabaseAdmin": { getSupabaseAdmin: () => client }, "@/lib/merchantLoyaltyServer": common,
  });
  const route = load("app/api/guest/loyalty/status/route.ts", {
    "@/lib/deviceCookie": { resolveDevice: async () => ({ id: guest, fresh: options.unsigned ?? false }) },
    "@/lib/playerAccountServer": { resolvePlayerSession: async (_request, id) => {
      assert.equal(id, guest); return options.session ? { sessionId: "server-verified-session" } : null;
    } },
    "@/lib/customerLoyaltyServer": service, "@/lib/merchantLoyaltyServer": common,
    "@/lib/tenant": { sanitizeTenantId: (s) => typeof s === "string" && /^[a-z0-9_]+$/.test(s) ? s : null },
  });
  return { calls, request(query = "tenant=venue_a", headers = {}) {
    return route.GET(new Request(`http://localhost/api/guest/loyalty/status?${query}`, { headers }));
  } };
}
for (const session of [false,true]) test(`balance read derives identity only from signed cookie/player session: ${session}`, async () => {
  const f = fixture({ session }); const response = await f.request();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store");
  const result = await response.json(); assert.equal(result.card.stampCount, 4); assert.equal(result.card.venueName, "Venue A");
  assert.equal(f.calls.length, 1);
});
test("explicit successful missing-account result is real zero; no profile/XP/local balance fallback", async () => {
  const response = await fixture({ data: { ok: true, ...card, stampCount: 0, hasAccount: false } }).request();
  assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.card.stampCount, 0); assert.equal(result.card.hasAccount, false);
  assert.equal(result.card.mode, undefined);
});
for (const error of [{ code: "PGRST202" }, { code: "42P01" }, { code: "42703" }, { code: "42501" },
  { code: "08006", message: "private connection details" }, { code: "P0001", message: "loyalty-settings-unavailable" },
  { code: "P0001", message: "module-settings-unavailable" }]) {
  test(`missing schema/RPC/access/config never returns zero: ${error.code}/${error.message ?? ""}`, async () => {
    const f = fixture({ error }); const response = await f.request();
    assert.equal(response.status, 503); const result = await response.json();
    assert.equal(result.ok, false); assert.equal(result.card, undefined); assert.equal(result.stampCount, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private connection/); assert.equal(f.calls.length, 1);
  });
}
test("connection exception is an explicit unavailable state, never a successful empty account", async () => {
  const response = await fixture({ connectionError: true }).request(); assert.equal(response.status, 503);
  assert.equal((await response.json()).reason, "loyalty-read-unavailable");
});
for (const [reason,status] of [["loyalty-player-session-required",403],["loyalty-module-disabled",403],
  ["loyalty-code-session-required",403],["loyalty-venue-inactive",403],["loyalty-auth-required",401]]) {
  test(`server denies balance access: ${reason}`, async () => {
    const response = await fixture({ error: { code: "P0001", message: reason } }).request();
    assert.equal(response.status,status);assert.equal((await response.json()).card,undefined);
  });
}
test("unsigned identity and forged account/venue/session selectors do not reach the RPC", async () => {
  const f = fixture({ unsigned: true }); assert.equal((await f.request()).status, 401); assert.equal(f.calls.length,0);
  for (const query of ["", "tenant=../other", "tenant=venue_a&tenant=venue_b",
    "tenant=venue_a&playerAccountId=other", "tenant=venue_a&venueId=other", "tenant=venue_a&guestId=other", "tenant=venue_a&playerSessionId=other"]) {
    const item = fixture(); assert.equal((await item.request(query)).status,400);assert.equal(item.calls.length,0);
  }
});
test("changing requested tenant never redirects the DB query or leaks the current venue's balance", async () => {
  const f = fixture(); const response = await f.request("tenant=venue_b");
  assert.equal(response.status,403);assert.equal((await response.json()).card,undefined);
  assert.equal(f.calls[0].args.p_venue_id,undefined);assert.equal(f.calls[0].args.p_venue_slug,undefined);
});
test("cross-origin balance reads are denied", async () => {
  for(const headers of [{Origin:"https://other.example"},{"Sec-Fetch-Site":"cross-site"}]) {
    const f=fixture();assert.equal((await f.request(undefined,headers)).status,403);assert.equal(f.calls.length,0);
  }
});
for(const bad of [null,[],{ok:false},{ok:true,...card,stampCount:null},{ok:true,...card,stampCount:-1},
  {ok:true,...card,stampCount:1.5},{ok:true,...card,stampCount:Number.MAX_SAFE_INTEGER+1},
  {ok:true,...card,hasAccount:false},{ok:true,...card,stampGoal:0},{ok:true,...card,rewardDescription:" "},
  {ok:true,...card,campaignModel:"CLIENT_DEFINED"},{ok:true,...card,checkedAt:"bad"}]) {
  test(`malformed financial data fails closed: ${JSON.stringify(bad)}`,async()=>{
    const response=await fixture({data:bad}).request();assert.equal(response.status,503);assert.equal((await response.json()).card,undefined);
  });
}
test("public response strips internal account and venue IDs",async()=>{
  const response=await fixture({data:{ok:true,...card,player_account_id:"private",venue_id:"private",guest_id:"private"}}).request();
  assert.equal(response.status,200);assert.doesNotMatch(JSON.stringify(await response.json()),/private/);
});

const uiDependencies = {
  react: React, "lucide-react": { Coffee, Gift }, "@/lib/customerLoyalty": contract,
  "@/components/DuelProvider": { useDuel: () => ({ tenantId: "venue_a" }) },
  "@/components/LoyaltyCustomerCode": { LoyaltyCustomerCode: () => React.createElement("button", null, "Kasa kodu oluştur") },
};
const { LoyaltyCardView } = load("components/DigitalLoyaltyCard.tsx", uiDependencies);
const htmlFor = (state) => renderToStaticMarkup(React.createElement(LoyaltyCardView, { state, onRefresh() {} }));
test("ready card renders real balance, bounded stamp grid, goal, reward and no DEMO",()=>{
  const html=htmlFor({status:"ready",card});assert.equal((html.match(/<li /g)??[]).length,6);
  assert.equal((html.match(/aria-label="Damga \d+: dolu"/g)??[]).length,4);
  assert.match(html,/Bir kahve/);assert.match(html,/Bakiyeyi yenile/);assert.match(html,/Kasa kodu oluştur/);
  assert.doesNotMatch(html,/DEMO|Örnek|ödülümü kullan/i);
});
test("genuine new-customer zero shows an empty card; account-present zero stays distinguishable",()=>{
  const html=htmlFor({status:"ready",card:{...card,stampCount:0,hasAccount:false}});
  assert.match(html,/Henüz kazanılmış ödülün yok/);assert.equal((html.match(/aria-label="Damga \d+: dolu"/g)??[]).length,0);
  assert.match(htmlFor({status:"ready",card:{...card,stampCount:0,hasAccount:true}}),/Henüz kazanılmış ödülün yok/);
});
test("loading/error states show neither zero/stamps nor code issuance; errors have explicit retry",()=>{
  const loading=htmlFor({status:"loading"});assert.match(loading,/yükleniyor/);assert.doesNotMatch(loading,/<li |Kasa kodu oluştur|0 \/ 6/);
  const error=htmlFor({status:"error",reason:"loyalty-read-unavailable"});
  assert.match(error,/Bakiyen gösterilmedi/);assert.match(error,/Tekrar dene/);assert.doesNotMatch(error,/<li |Kasa kodu oluştur|DEMO/);
});
test("balances above goal are not clamped or converted into a redemption action",()=>{
  const html=htmlFor({status:"ready",card:{...card,stampCount:12}});
  assert.match(html,/12 \/ 6 damga/);assert.equal((html.match(/<li /g)??[]).length,6);
  assert.match(html,/Kullanılabilir ödüllerin/);
});

// Event/effect harness, not real-browser acceptance evidence.
const flush=()=>new Promise(ok=>setImmediate(ok));
test("earned reward snapshots remain visible when remainder resets to zero",()=>{
  const rewards=[{rewardId:"11111111-1111-4111-8111-111111111111",stampGoal:3,rewardDescription:"Earlier gift",campaignModel:"PER_ITEM",earnedAt:"2026-11-29"},
    {rewardId:"22222222-2222-4222-8222-222222222222",stampGoal:3,rewardDescription:"Second gift",campaignModel:"PER_ITEM",earnedAt:"2026-11-29"}];
  const html=htmlFor({status:"ready",card:{...card,stampGoal:3,stampCount:0,availableRewardsCount:2,availableRewards:rewards}});
  assert.match(html,/Kullanılabilir ödüllerin: 2/);assert.match(html,/Earlier gift/);assert.match(html,/Second gift/);
  assert.doesNotMatch(html,/Ödül kullanımı henüz açık değil/);
});
function componentFixture() {
  const slots=[],requests=[],windowListeners=new Map(),documentListeners=new Map();let cursor=0,effect=null,cleanup=null,tenant="venue_a",lastDeps=null;
  const react={
    useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==="function"?initial():initial;return[slots[i],v=>{slots[i]=typeof v==="function"?v(slots[i]):v;}];},
    useRef(initial){const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i];},
    useEffect(callback,deps){if(!lastDeps||lastDeps!==deps[0]){effect=callback;lastDeps=deps[0];}},
  };
  const {DigitalLoyaltyCard}=load("components/DigitalLoyaltyCard.tsx",{...uiDependencies,react,
    "@/components/DuelProvider":{useDuel:()=>({tenantId:tenant})}}, {
    window:{setTimeout,clearTimeout,setInterval,clearInterval,addEventListener:(k,v)=>windowListeners.set(k,v),removeEventListener:k=>windowListeners.delete(k)},
    document:{visibilityState:"visible",addEventListener:(k,v)=>documentListeners.set(k,v),removeEventListener:k=>documentListeners.delete(k)},
    fetch:(url,options)=>new Promise((resolve,reject)=>requests.push({url,options,resolve,reject})),
  });
  const render=()=>{cursor=0;return DigitalLoyaltyCard();};
  function effects(){if(effect){cleanup?.();cleanup=effect();effect=null;}}
  return {render,effects,requests,windowListeners,documentListeners,setTenant(v){tenant=v;},unmount(){cleanup?.();},
    async respond(i,body={ok:true,card},status=200){requests[i].resolve(Response.json(body,{status}));await flush();}};
}
test("manual/focus refreshes coalesce, loading hides stale data, errors never retain a successful balance",async()=>{
  const f=componentFixture();assert.equal(f.render().props.state.status,"loading");f.effects();
  assert.equal(f.requests[0].options.cache,"no-store");assert.equal(f.requests[0].options.credentials,"same-origin");
  await f.respond(0);assert.equal(f.render().props.state.card.stampCount,4);
  f.render().props.onRefresh();f.render().props.onRefresh();f.windowListeners.get("focus")();
  assert.equal(f.requests.length,2);assert.equal(f.render().props.state.status,"loading");
  await f.respond(1,{ok:false,reason:"loyalty-read-unavailable"},503);
  assert.equal(f.render().props.state.status,"error");assert.equal(f.render().props.state.card,undefined);
  f.render().props.onRefresh();await f.respond(2,{ok:true,card:{...card,stampCount:0,hasAccount:false}});
  assert.equal(f.render().props.state.card.stampCount,0);f.unmount();
});
test("profile recovery invalidates in-flight reads; late old-identity response cannot replace new account",async()=>{
  const f=componentFixture();f.render();f.effects();
  f.windowListeners.get("customer-profile-changed")();assert.equal(f.requests[0].options.signal.aborted,true);
  await f.respond(0,{ok:true,card:{...card,stampCount:99}});assert.equal(f.render().props.state.status,"loading");
  await f.respond(1,{ok:true,card:{...card,stampCount:0,hasAccount:false}});assert.equal(f.render().props.state.card.stampCount,0);
  f.windowListeners.get("storage")({key:"game-score"});assert.equal(f.requests.length,2);
  f.windowListeners.get("storage")({key:"customer_profile"});assert.equal(f.render().props.state.status,"loading");
  await f.respond(2);f.unmount();
});
test("venue change hides old balance immediately and cleanup aborts requests/listeners",async()=>{
  const f=componentFixture();f.render();f.effects();await f.respond(0);
  f.setTenant("venue_b");assert.equal(f.render().props.state.status,"loading");f.effects();
  assert.match(f.requests[1].url,/tenant=venue_b/);
  await f.respond(1,{ok:true,card:{...card,venueSlug:"venue_b",stampCount:8}});
  assert.equal(f.render().props.state.card.stampCount,8);
  f.render().props.onRefresh();f.unmount();assert.equal(f.requests[2].options.signal.aborted,true);
  assert.equal(f.windowListeners.size,0);assert.equal(f.documentListeners.size,0);await f.respond(2);
});
