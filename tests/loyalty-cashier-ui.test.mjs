// Hook harness for the current cashier UX. Real browser evidence is separate.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as jsx from "react/jsx-runtime";
import * as cryptoModule from "node:crypto";
function load(file,deps={},globals={}){
 const exports={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText,
 {exports,Response,URL,crypto,AbortSignal,...globals,require:n=>n==="react/jsx-runtime"?jsx:deps[n]??(()=>{throw Error(n);})()});return exports;
}
const codes=load("lib/loyaltyCode.ts"),purchases=load("lib/loyaltyPurchase.ts",{"@/lib/loyaltyCode":codes}),rewards=load("lib/loyaltyRewards.ts",{"@/lib/loyaltyCode":codes});
const server=load("lib/loyaltyCodeServer.ts",{"server-only":{},"node:crypto":cryptoModule},{process:{env:{ECONOMY_COOKIE_SECRET:"fixture-only-secret"}}});
const flush=()=>new Promise(setImmediate),event={preventDefault(){}};
function nodes(t){if(!t||typeof t!=="object")return[];return[t,...[t.props?.children].flat(Infinity).flatMap(nodes)];}
function text(t){if(typeof t==="string"||typeof t==="number")return String(t);if(!t||typeof t!=="object")return"";return[t.props?.children].flat(Infinity).map(text).join(" ");}
function fixture({model="PER_ITEM",failFirst=false,rewardCount=1,lookupReason=null,duplicate=false}={}){
 const slots=[],calls=[];let cursor=0,fail=failFirst;
 const react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=initial;return[slots[i],v=>slots[i]=typeof v==="function"?v(slots[i]):v];},useRef(initial){const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i];}};
 const customer={ok:true,customerName:"Test Guest",campaignModel:model,stampGoal:3,balance:2,expiresAt:"2030-01-01",availableRewardsCount:rewardCount,
 availableRewards:rewardCount?[{rewardId:"11111111-1111-4111-8111-111111111111",stampGoal:3,rewardDescription:"Test gift",campaignModel:model,earnedAt:"2026-11-29"}]:[]};
 const {MerchantLoyaltyCashier}=load("components/MerchantLoyaltyCashier.tsx",{react,"@/lib/loyaltyCode":codes,"@/lib/loyaltyPurchase":purchases,"@/lib/loyaltyRewards":rewards},{
 fetch:async(url,opts)=>{const body=JSON.parse(opts.body);calls.push({url,body});
 if(url.includes("/customer?"))return Response.json(lookupReason?{ok:false,reason:lookupReason}:customer,{status:lookupReason?400:200});
 if(fail){fail=false;throw Error("fixture network");}
 return Response.json({ok:true,duplicate,stamps_awarded:model==="PER_ITEM"?body.eligibleItemCount:1,balance_after:0,rewards_earned:1,
 customer:{...customer,balance:0,availableRewardsCount:rewardCount+1}});
 }});
 const render=()=>{cursor=0;return MerchantLoyaltyCashier({tenantId:"venue_a"});};
 const button=(label)=>{const b=nodes(render()).find(n=>n.type==="button"&&(text(n)===label||n.props["aria-label"]===label));assert.ok(b,label);return b;};
 const submit=()=>nodes(render()).filter(n=>n.type==="form")[1].props.onSubmit(event);
 return {calls,render,button,submit,async match(){nodes(render()).find(n=>n.type==="input").props.onChange({target:{value:"012345"}});nodes(render()).find(n=>n.type==="form").props.onSubmit(event);await flush();}};
}
test("six digits, leading zeroes, no alphabet tokens; tenant HMAC namespaces differ",()=>{
 for(let n=0;n<100;n++)assert.match(server.createLoyaltyCode(),/^[0-9]{6}$/);
 assert.equal(codes.normalizeLoyaltyCode("000017"),"000017");assert.equal(codes.normalizeLoyaltyCode("12345"),null);
 assert.equal(codes.normalizeLoyaltyCode("0123456789ABCDEF"),"0123456789ABCDEF"); // legacy receipt retry only
 assert.notEqual(server.hashLoyaltyCode("000017","venue_a"),server.hashLoyaltyCode("000017","venue_b"));
});
test("localhost and Preview cookie secrets cannot split the shared DEV code namespace",()=>{
 const deps={"server-only":{},"node:crypto":cryptoModule};
 const a=load("lib/loyaltyCodeServer.ts",deps,{process:{env:{SUPABASE_SERVICE_ROLE_KEY:"fixture-shared-service-key",ECONOMY_COOKIE_SECRET:"fixture-cookie-a"}}});
 const b=load("lib/loyaltyCodeServer.ts",deps,{process:{env:{SUPABASE_SERVICE_ROLE_KEY:"fixture-shared-service-key",ECONOMY_COOKIE_SECRET:"fixture-cookie-b"}}});
 assert.equal(a.hashLoyaltyCode("000017","venue_a"),b.hashLoyaltyCode("000017","venue_a"));
});
for(const model of ["PER_ITEM","PER_PURCHASE"])test(model+" explicit action is approval; no receipt/checkbox; frozen idempotency",async()=>{
 const f=fixture({model,failFirst:true});await f.match();
 f.button("Ürün artır").props.onClick();f.button("Ürün artır").props.onClick();
 assert.equal(nodes(f.render()).filter(n=>n.type==="input"&&n.props.type==="checkbox").length,0);
 assert.equal(nodes(f.render()).filter(n=>n.type==="input").length,1);
 assert.ok(f.button(model==="PER_ITEM"?"3 damga ver":"1 damga ver"));
 f.submit();f.submit();await flush();assert.equal(f.calls.length,2);
 f.submit();await flush();assert.equal(f.calls.length,3);assert.deepEqual(f.calls[1].body,f.calls[2].body);
 assert.equal(f.calls[2].body.ownerConfirmed,true);assert.equal(f.calls[2].body.eligibleItemCount,3);
 assert.equal(f.calls[2].body.purchaseReference,"purchase:"+f.calls[2].body.idempotencyKey);
 assert.match(text(f.render()),/0\s*\/\s*3\s+damga/);assert.match(text(f.render()),/2\s+kullanılabilir ödül/);
 f.submit();await flush();assert.equal(f.calls.length,3);f.button("Yeni müşteri").props.onClick();assert.equal(nodes(f.render()).filter(n=>n.type==="form").length,1);
});
test("quantity steppers clamp 1..20 and cannot submit an out-of-range quantity",async()=>{
 const f=fixture();await f.match();assert.equal(f.button("Ürün azalt").props.disabled,true);
 for(let n=0;n<30;n++)f.button("Ürün artır").props.onClick();assert.equal(f.button("Ürün artır").props.disabled,true);
 f.submit();await flush();assert.equal(f.calls[1].body.eligibleItemCount,20);
});
test("reward selection and explicit redeem action required; double submission sends once",async()=>{
 const f=fixture();await f.match();f.button("Ödül kullan").props.onClick();assert.equal(f.button("Seçilen ödülü kullan").props.disabled,true);
 const radio=nodes(f.render()).find(n=>n.type==="input"&&n.props.type==="radio");radio.props.onChange();
 assert.equal(f.button("Seçilen ödülü kullan").props.disabled,false);f.submit();f.submit();await flush();
 assert.equal(f.calls.length,2);assert.match(f.calls[1].url,/rewards\/redeem/);
 assert.equal(f.calls[1].body.redemptionReference,"redemption:"+f.calls[1].body.idempotencyKey);assert.equal(f.calls[1].body.ownerConfirmed,true);
});
test("no reward cannot redeem even with synthetic submit",async()=>{
 const f=fixture({rewardCount:0});await f.match();f.button("Ödül kullan").props.onClick();f.submit();await flush();assert.equal(f.calls.length,1);
});
for(const reason of ["loyalty-code-invalid","loyalty-code-used","loyalty-code-attempt-limit"])test("lookup denial shows no customer: "+reason,async()=>{
 const f=fixture({lookupReason:reason});await f.match();assert.equal(nodes(f.render()).filter(n=>n.type==="form").length,1);assert.match(text(f.render()),new RegExp(codes.loyaltyNotice(reason).slice(0,12)));
});
