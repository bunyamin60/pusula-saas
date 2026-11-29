"use client";
import { useRef, useState, type FormEvent } from "react";
import { loyaltyNotice } from "@/lib/loyaltyCode";
import { parseLoyaltyPurchase, type LoyaltyPurchaseInput } from "@/lib/loyaltyPurchase";
import { parseCashierCustomer, parseRewardRedemption, type LoyaltyCashierCustomer } from "@/lib/loyaltyRewards";
type Pending={kind:"stamp";input:LoyaltyPurchaseInput}|{kind:"reward";input:NonNullable<ReturnType<typeof parseRewardRedemption>>};
const button="min-h-12 w-full rounded-xl bg-[var(--btn-primary)] px-4 py-3 font-bold text-[var(--btn-text)] disabled:opacity-50";
export function MerchantLoyaltyCashier({tenantId}:{tenantId:string}){
 const [code,setCode]=useState(""),[preview,setPreview]=useState<LoyaltyCashierCustomer|null>(null);
 const [action,setAction]=useState<"stamp"|"reward">("stamp"),[rewardId,setRewardId]=useState("");
 const [quantity,setQuantity]=useState(1),[busy,setBusy]=useState(false),[message,setMessage]=useState(""),[receipt,setReceipt]=useState<string|null>(null),[attempted,setAttempted]=useState(false);
 const inFlight=useRef(false),pending=useRef<Pending|null>(null),estimated=preview?.campaignModel==="PER_PURCHASE"?1:quantity;
 async function post(path:string,body:unknown){
  const r=await fetch(`/api/merchant/loyalty/${path}?venue=${encodeURIComponent(tenantId)}`,{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  const d=await r.json();if(!r.ok||d.ok!==true)throw new Error(d.reason??"failed");return d;
 }
 async function lookup(e:FormEvent){e.preventDefault();if(inFlight.current||attempted)return;inFlight.current=true;setBusy(true);setMessage("");
  try{const p=parseCashierCustomer(await post("customer",{customerCode:code}));if(!p)throw new Error("loyalty-schema-unavailable");setPreview(p);setRewardId("");}
  catch(e){setPreview(null);setMessage(loyaltyNotice(e instanceof Error?e.message:"failed"));}finally{inFlight.current=false;setBusy(false);}
 }
 async function submit(e:FormEvent){e.preventDefault();if(inFlight.current||receipt||!preview)return;
  if(!pending.current){const key=crypto.randomUUID();
   if(action==="stamp"){const input=parseLoyaltyPurchase({customerCode:code,eligibleItemCount:quantity,ownerConfirmed:true,expectedCampaignModel:preview.campaignModel,idempotencyKey:key,purchaseReference:"purchase:"+key});if(!input)return;pending.current={kind:"stamp",input};}
   else{const input=parseRewardRedemption({customerCode:code,rewardId,ownerConfirmed:true,idempotencyKey:key,redemptionReference:"redemption:"+key});if(!input)return;pending.current={kind:"reward",input};}
  }
  inFlight.current=true;setBusy(true);setAttempted(true);setMessage("");
  try{const op=pending.current,r=await post(op.kind==="stamp"?"stamps":"rewards/redeem",op.input);
   setReceipt(r.duplicate?"İşlem zaten kayıtlı; tekrar uygulanmadı.":op.kind==="stamp"?`${r.stamps_awarded} damga verildi. ${r.rewards_earned??0} ödül kazanıldı.`:"Ödül kullanıldı.");
   const p=parseCashierCustomer(r.customer);setPreview(p);if(!p)setMessage("İşlem kaydedildi. Güncel durum için yeni kodla eşleştirin.");
  }catch(e){setMessage(loyaltyNotice(e instanceof Error?e.message:"failed"));}finally{inFlight.current=false;setBusy(false);}
 }
 function reset(){pending.current=null;setCode("");setPreview(null);setAction("stamp");setRewardId("");setQuantity(1);setMessage("");setReceipt(null);setAttempted(false);}
 return <section className="space-y-4" aria-label="Sadakat kasası"><h1 className="text-xl font-extrabold">Sadakat Kasası</h1>
 <form onSubmit={e=>void lookup(e)} className="space-y-3 rounded-2xl border border-[var(--border)] p-4">
 <label className="block font-bold">Müşteri kodu<input className="mt-2 min-h-12 w-full rounded-xl border bg-[var(--bg-canvas)] px-3 text-center font-mono text-2xl tracking-widest" value={code}
 onChange={e=>{setCode(e.target.value.replace(/\D/g,"").slice(0,6));setPreview(null);}} inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="000000" autoComplete="off" disabled={busy||attempted} required /></label>
 <button className={button} disabled={busy||attempted||code.length!==6}>{busy?"İşleniyor...":"Müşteriyi eşleştir"}</button></form>
 {preview?<form onSubmit={e=>void submit(e)} className="space-y-4 rounded-2xl border border-[var(--border)] p-4">
 <p className="break-words font-bold">{preview.customerName}</p><div className="grid grid-cols-2 gap-3 text-center"><p>{preview.balance} / {preview.stampGoal} damga</p><p className="font-bold">{preview.availableRewardsCount} kullanılabilir ödül</p></div>
 {!receipt?<><div className="grid grid-cols-2 gap-2">{(["stamp","reward"] as const).map(k=><button key={k} type="button" aria-pressed={action===k} disabled={busy||attempted} onClick={()=>setAction(k)} className="min-h-12 rounded-xl border font-bold">{k==="stamp"?"Damga ver":"Ödül kullan"}</button>)}</div>
 {action==="stamp"?<div><p className="text-sm">Uygun ürün adedi · İşletmeci beyanı</p><div className="mt-2 flex items-center gap-4">
 <button type="button" aria-label="Ürün azalt" disabled={busy||attempted||quantity<=1} onClick={()=>setQuantity(n=>Math.max(1,n-1))} className="size-12 rounded-xl border">−</button>
 <output aria-label="Ürün adedi" className="flex-1 text-center text-2xl font-bold">{quantity}</output>
 <button type="button" aria-label="Ürün artır" disabled={busy||attempted||quantity>=20} onClick={()=>setQuantity(n=>Math.min(20,n+1))} className="size-12 rounded-xl border">+</button></div></div>
 :<fieldset disabled={busy||attempted} className="space-y-2"><legend className="mb-2 font-bold">Kullanılabilir ödüller</legend>{preview.availableRewards.length===0?<p>Kullanılabilir ödül yok.</p>:preview.availableRewards.map(r=><label key={r.rewardId} className="flex min-h-12 items-center gap-3 rounded-xl border p-3"><input type="radio" name="reward" value={r.rewardId} checked={rewardId===r.rewardId} onChange={()=>setRewardId(r.rewardId)} /><span className="min-w-0 break-words">{r.rewardDescription}</span></label>)}</fieldset>}
 <button className={button} disabled={busy||(!attempted&&action==="reward"&&!rewardId)}>{busy?"İşleniyor...":attempted?"Aynı işlemi tekrar gönder":action==="stamp"?`${estimated} damga ver`:"Seçilen ödülü kullan"}</button></>:null}</form>:null}
 {message?<p role="alert" className="rounded-xl border p-3 text-sm">{message}</p>:null}
 {receipt?<p role="status" className="rounded-xl bg-[var(--bg-canvas)] p-4 font-bold">{receipt}</p>:null}
 <button type="button" disabled={busy} onClick={reset} className="min-h-12 w-full rounded-xl border font-bold">{attempted?"Yeni müşteri":"Temizle"}</button></section>;
}
