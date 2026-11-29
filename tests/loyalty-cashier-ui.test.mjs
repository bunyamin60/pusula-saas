// Hook/event harness: UI behavior evidence, not a real-browser acceptance test.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as jsx from "react/jsx-runtime";

function load(file, dependencies, globals = {}) {
  const source = ts.transpileModule(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(source, { exports, ...globals, require(name) {
    if (name === "react/jsx-runtime") return jsx;
    if (!(name in dependencies)) throw Error(`Unexpected ${name}`);
    return dependencies[name];
  } });
  return exports;
}
const codes = load("lib/loyaltyCode.ts", {});
const purchase = load("lib/loyaltyPurchase.ts", { "@/lib/loyaltyCode": codes });
const rewardsContract = load("lib/loyaltyRewards.ts", { "@/lib/loyaltyCode": codes });
function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  const children = tree.props?.children;
  return [tree, ...(Array.isArray(children) ? children.flat(Infinity) : [children]).flatMap(nodes)];
}
function text(tree) {
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (!tree || typeof tree !== "object") return "";
  const c = tree.props?.children;
  return (Array.isArray(c) ? c.flat(Infinity) : [c]).map(text).join(" ");
}
const flush = () => new Promise((ok) => setImmediate(ok));
const event = { preventDefault() {} };
function fixture({ model = "PER_ITEM", failFirst = false, duplicate = false, rewards = 2,
  lookupError, redeemError, failRedeemFirst = false, missingRewards = false, missingRefresh = false } = {}) {
  const slots = [], calls = []; let cursor = 0, keys = 0;
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useRef(initial) { const i = cursor++; if (!(i in slots)) slots[i] = { current: initial }; return slots[i]; },
  };
  const { MerchantLoyaltyCashier } = load("components/MerchantLoyaltyCashier.tsx", {
    react, "@/lib/loyaltyCode": codes, "@/lib/loyaltyPurchase": purchase, "@/lib/loyaltyRewards": rewardsContract,
  }, { AbortSignal, crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++keys).padStart(12,"0")}` },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body); calls.push({ url, body });
      const availableRewards = Array.from({length: rewards},(_,i)=>({rewardId:`11111111-1111-4111-8111-${String(i+1).padStart(12,"0")}`,
        stampGoal:5,rewardDescription:`Old gift ${i+1}`,campaignModel:"PER_ITEM",earnedAt:"2026-11-24T12:00:00Z"}));
      const customer = {ok:true,customerName:"Fixture Customer",campaignModel:model,stampGoal:6,balance:1,expiresAt:"2030-01-01",
        ...(missingRewards?{}:{availableRewardsCount:rewards,availableRewards})};
      if (url.includes("/customer?")) return lookupError?Response.json({ok:false,reason:lookupError},{status:403}):Response.json(customer);
      if (url.includes("/rewards/redeem?")) {
        if(failRedeemFirst&&calls.filter(c=>c.url.includes("/rewards/redeem?")).length===1)throw Error("network-failure");
        if(redeemError)return Response.json({ok:false,reason:redeemError},{status:409});
        return Response.json({ok:true,duplicate,rewardDescription:"Old gift 1",customer:missingRefresh?null:
          {...customer,balance:2,availableRewardsCount:Math.max(0,rewards-1),availableRewards:availableRewards.slice(1)}});
      }
      if (failFirst && calls.filter(c => c.url.includes("/stamps?")).length === 1) throw Error("network-failure");
      return Response.json({ ok: true, duplicate, stamps_awarded: model === "PER_ITEM" ? body.eligibleItemCount : 1, balance_after: 4 });
    },
  });
  const render = () => { cursor = 0; return MerchantLoyaltyCashier({ tenantId: "venue_a" }); };
  async function match() {
    let tree = render(); nodes(tree).find(n => n.type === "input").props.onChange({ target: { value: "0123456789ABCDEF" } });
    tree = render(); const form = nodes(tree).find(n => n.type === "form");
    form.props.onSubmit(event); form.props.onSubmit(event); await flush(); return render();
  }
  function fill({ qty = "3", confirm = true } = {}) {
    let tree = render(), form = nodes(tree).filter(n => n.type === "form")[1];
    nodes(form).find(n => n.type === "input" && n.props.type === "number").props.onChange({ target: { value: qty } });
    nodes(form).find(n => n.type === "input" && !n.props.type).props.onChange({ target: { value: "receipt-ui" } });
    tree = render(); form = nodes(tree).filter(n => n.type === "form")[1];
    nodes(form).find(n => n.type === "input" && n.props.type === "checkbox").props.onChange({ target: { checked: confirm } });
    return render();
  }
  function chooseReward({ select = true, confirm = true, id } = {}) {
    let tree=render();nodes(tree).find(n=>n.type==="button"&&text(n)==="Ödül kullan").props.onClick();
    tree=render();const form=nodes(tree).filter(n=>n.type==="form")[1];
    const radio=nodes(form).find(n=>n.type==="input"&&n.props.type==="radio"&&(!id||n.props.value===id));
    if(select&&radio)radio.props.onChange();
    nodes(form).find(n=>n.type==="input"&&!n.props.type).props.onChange({target:{value:"reward-ui"}});
    tree=render();nodes(tree).find(n=>n.type==="input"&&n.props.type==="checkbox").props.onChange({target:{checked:confirm}});
    return render();
  }
  return { render, match, fill, chooseReward, calls };
}
test("cashier starts with customer code only, without account-ID entry or customer list", () => {
  const tree = fixture().render();
  assert.equal(nodes(tree).filter(n => n.type === "input").length, 1);
  assert.equal(nodes(tree).filter(n => n.type === "select").length, 0);
  assert.equal(nodes(tree).filter(n => n.type === "input")[0].props.placeholder, "XXXX XXXX XXXX XXXX");
});
for (const model of ["PER_ITEM", "PER_PURCHASE"]) test(`${model} preview and explicit owner approval before any stamp request`, async () => {
  const f = fixture({ model }); await f.match();
  assert.equal(f.calls.length, 1); // Duplicate lookup clicks coalesced.
  let tree = f.fill({ confirm: false });
  nodes(tree).filter(n => n.type === "form")[1].props.onSubmit(event); await flush();
  assert.equal(f.calls.length, 1);
  tree = f.fill(); assert.match(text(tree), new RegExp(`Verilecek:.*${model === "PER_ITEM" ? 3 : 1}`));
  const form = nodes(tree).filter(n => n.type === "form")[1]; form.props.onSubmit(event); form.props.onSubmit(event); await flush();
  assert.equal(f.calls.filter(c => c.url.includes("/stamps?")).length, 1);
  const body = f.calls.at(-1).body;
  assert.equal(body.expectedCampaignModel, model); assert.equal(body.playerAccountId, undefined); assert.equal(body.ownerConfirmed, true);
  assert.match(text(f.render()), /damga eklendi/);
});
test("network retry freezes payload/key; duplicate success does not start a new award", async () => {
  const f = fixture({ failFirst: true, duplicate: true }); await f.match(); let tree = f.fill();
  nodes(tree).filter(n => n.type === "form")[1].props.onSubmit(event); await flush();
  tree = f.render(); assert.match(text(tree), /Aynı işlemi tekrar gönder/);
  assert.ok(nodes(tree).filter(n => n.type === "input").every(n => n.props.disabled));
  nodes(tree).filter(n => n.type === "form")[1].props.onSubmit(event); await flush();
  const requests = f.calls.filter(c => c.url.includes("/stamps?"));
  assert.deepEqual(requests[0].body, requests[1].body);
  tree = f.render(); assert.match(text(tree), /ikinci kez damga eklenmedi/);
  nodes(tree).filter(n => n.type === "form")[1].props.onSubmit(event); await flush();
  assert.equal(f.calls.filter(c => c.url.includes("/stamps?")).length, 2);
});
for (const qty of ["0", "21", "1.5", ""]) test(`UI rejects quantity ${JSON.stringify(qty)} even on manual form submit`, async () => {
  const f = fixture(); await f.match(); const tree = f.fill({ qty });
  nodes(tree).filter(n => n.type === "form")[1].props.onSubmit(event); await flush();
  assert.equal(f.calls.length, 1);
});

test("reward selection shows earned snapshots; explicit approval and selection are both required",async()=>{
  const f=fixture();await f.match();
  for(const options of [{select:false},{confirm:false}]){
    const tree=f.chooseReward(options);nodes(tree).filter(n=>n.type==="form")[1].props.onSubmit(event);await flush();
    assert.equal(f.calls.length,1);
  }
  const tree=f.chooseReward();assert.match(text(tree),/Old gift 1/);assert.match(text(tree),/Kazanıldığı hedef:\s+5/);
  const form=nodes(tree).filter(n=>n.type==="form")[1];form.props.onSubmit(event);form.props.onSubmit(event);await flush();
  const writes=f.calls.filter(c=>c.url.includes("/rewards/redeem?"));assert.equal(writes.length,1);
  assert.deepEqual(Object.keys(writes[0].body).sort(),["customerCode","rewardId","idempotencyKey","redemptionReference","ownerConfirmed"].sort());
  assert.equal(writes[0].body.ownerConfirmed,true);assert.match(writes[0].url,/venue=venue_a$/);
  const after=f.render();assert.match(text(after),/Ödül kullanımı kaydedildi/);assert.match(text(after),/Güncel bakiye:\s+2/);
  assert.match(text(after),/Kalan ödül:\s+1/);assert.doesNotMatch(text(nodes(after).find(n=>n.type==="fieldset")),/Old gift 1/);
  assert.match(text(nodes(after).find(n=>n.type==="fieldset")),/Old gift 2/);
  nodes(after).filter(n=>n.type==="form")[1].props.onSubmit(event);await flush();assert.equal(f.calls.length,2);
  // No second lookup with a consumed code; list/balance came from the receipt.
  assert.equal(f.calls.filter(c=>c.url.includes("/customer?")).length,1);
});
test("no rewards means no redeem action, even if a form submit is forced",async()=>{
  const f=fixture({rewards:0});await f.match();const tree=f.chooseReward();assert.match(text(tree),/Kullanılabilir ödül yok/);
  const submit=nodes(tree).find(n=>n.type==="button"&&text(n)==="Onayla ve ödülü kullan");assert.equal(submit.props.disabled,true);
  nodes(tree).filter(n=>n.type==="form")[1].props.onSubmit(event);await flush();assert.equal(f.calls.length,1);
});
test("reward retry freezes selection, reference and idempotency key; duplicate success is explicit",async()=>{
  const f=fixture({failRedeemFirst:true,duplicate:true});await f.match();let tree=f.chooseReward();
  nodes(tree).filter(n=>n.type==="form")[1].props.onSubmit(event);await flush();tree=f.render();
  assert.match(text(tree),/Aynı işlemi tekrar gönder/);assert.ok(nodes(tree).filter(n=>n.type==="input").every(n=>n.props.disabled));
  assert.ok(nodes(tree).filter(n=>n.type==="button"&&n.props["aria-pressed"]!==undefined).every(n=>n.props.disabled));
  nodes(tree).filter(n=>n.type==="form")[1].props.onSubmit(event);await flush();
  const writes=f.calls.filter(c=>c.url.includes("/rewards/redeem?"));assert.equal(writes.length,2);assert.deepEqual(writes[0].body,writes[1].body);
  assert.match(text(f.render()),/ödül ikinci kez kullanılmadı/);
});
for(const reason of ["loyalty-code-invalid","loyalty-code-used","loyalty-reward-already-used","loyalty-reward-not-found","loyalty-owner-required","loyalty-module-disabled"])
  test(`server rejection is displayed without faking a successful redemption: ${reason}`,async()=>{
    const f=fixture({redeemError:reason});await f.match();const tree=f.chooseReward();nodes(tree).filter(n=>n.type==="form")[1].props.onSubmit(event);await flush();
    assert.match(text(f.render()),new RegExp(codes.loyaltyNotice(reason).replace(/[.*+?^${}()|[\]\\]/g,"\\$&")));
    assert.equal(nodes(f.render()).filter(n=>n.props?.role==="status").length,0);
    assert.equal(f.calls.filter(c=>c.url.includes("/stamps?")).length,0);
  });
for(const reason of ["loyalty-code-invalid","loyalty-code-used","loyalty-owner-required"])
  test(`unsuccessful code lookup cannot show another customer or rewards: ${reason}`,async()=>{
    const f=fixture({lookupError:reason});const tree=await f.match();assert.equal(nodes(tree).filter(n=>n.type==="form").length,1);
    assert.equal(f.calls.length,1);assert.equal(text(tree).includes("Old gift"),false);
  });
test("missing reward schema blocks lookup rather than inventing zero; missing refresh preserves confirmed financial success",async()=>{
  const missing=fixture({missingRewards:true});const tree=await missing.match();assert.equal(nodes(tree).filter(n=>n.type==="form").length,1);
  assert.match(text(tree),/altyapısı henüz hazır değil/);
  const f=fixture({missingRefresh:true});await f.match();nodes(f.chooseReward()).filter(n=>n.type==="form")[1].props.onSubmit(event);await flush();
  assert.match(text(f.render()),/Ödül kullanımı kaydedildi/);assert.match(text(f.render()),/güncel bakiye ve ödüller alınamadı/);
  assert.equal(text(f.render()).includes("Kalan ödül: 0"),false);
});
