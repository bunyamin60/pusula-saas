"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { weeklyDate, weeklyError, weeklyPrizeLabel, weeklyRequest, type WeeklyCustomerState, type WeeklyOwnerState, type WeeklyPreview, type WeeklyTerms } from "@/lib/weeklyPrizes";

const box = "rounded-2xl border border-[var(--border)] bg-[var(--card-surface)] p-4";
const button = "min-h-11 rounded-xl bg-[var(--btn-primary)] px-4 py-3 font-bold text-[var(--btn-text)] disabled:opacity-50";
const input = "min-h-11 w-full rounded-xl border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2";
function Terms({terms}:{terms:WeeklyTerms}) {
  return <div className="space-y-1 text-sm"><p className="font-bold">{terms.enabled ? `Haftanın birincisine: ${weeklyPrizeLabel(terms)}` : "Bu hafta ödül kapalı"}</p>
    {terms.endsAt ? <p>Bitiş: {weeklyDate(terms.endsAt)} (Türkiye saati)</p> : null}</div>;
}
export function WeeklyCustomerPrizes() {
  const [data,setData]=useState<WeeklyCustomerState|null>(null);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const [code,setCode]=useState<{code:string;expiresAt:string;prizeId:string}|null>(null);
  const refresh=useCallback(async()=>{
    const next=await weeklyRequest<WeeklyCustomerState>("/api/guest/weekly-prizes");
    setData(next); setError("");
    setCode(old=>old && !next.prizes.find(p=>p.id===old.prizeId)?.redeemed ? old : null);
  },[]);
  useEffect(()=>{
    let alive=true;
    let timer:ReturnType<typeof setTimeout>;
    async function poll() {
      if (document.visibilityState === "visible") {
        try { const next=await weeklyRequest<WeeklyCustomerState>("/api/guest/weekly-prizes"); if(alive){setData(next);setError("");setCode(old=>old && !next.prizes.find(p=>p.id===old.prizeId)?.redeemed ? old:null);} }
        catch(e){if(alive)setError(weeklyError(e));}
      }
      if(alive)timer=setTimeout(()=>void poll(),15000);
    }
    void poll(); return ()=>{alive=false;clearTimeout(timer);};
  },[]);
  async function issue(prizeId:string){
    if(lock.current)return; lock.current=true;setBusy(true);
    try {const result=await weeklyRequest<{code:string;expiresAt:string}>("/api/guest/weekly-prizes",{prizeId});setCode({...result,prizeId});setError("");}
    catch(e){setError(weeklyError(e));} finally{lock.current=false;setBusy(false);}
  }
  return <div className="mt-4 space-y-3" aria-label="Haftalık lig ödülleri">
    {data ? <Terms terms={data.current}/> : !error ? <p className="text-sm">Lig ödülü yükleniyor...</p>:null}
    {error ? <p role="alert" className="text-sm">{error} <button onClick={()=>void refresh().catch(e=>setError(weeklyError(e)))} className="underline">Yenile</button></p>:null}
    {data?.prizes.map(p=><div key={p.id} className={box}>
      <p className="font-bold">{p.redeemed?"Kullanılmış lig ödülü":"Kazandığın lig ödülü"}</p>
      <p>{weeklyPrizeLabel(p)}</p><p className="text-xs">{weeklyDate(p.weekStart)} haftası · 1. sıra</p>
      {!p.redeemed ? <button disabled={busy} className={`${button} mt-2 w-full`} onClick={()=>void issue(p.id)}>Lig ödülü kasa kodu</button>:null}
      {code?.prizeId===p.id ? <div className="mt-2 break-all rounded-xl bg-[var(--bg-canvas)] p-3"><p className="font-mono text-lg font-bold select-all">{code.code}</p><p className="text-xs">Yalnız lig ödülü için · {weeklyDate(code.expiresAt)} tarihine kadar</p></div>:null}
    </div>)}
  </div>;
}

export function MerchantWeeklyPrizes({tenantId}:{tenantId:string}) {
  const url=`/api/merchant/weekly-prizes?venue=${encodeURIComponent(tenantId)}`;
  const [data,setData]=useState<WeeklyOwnerState|null>(null);
  const [draft,setDraft]=useState<WeeklyTerms|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[message,setMessage]=useState("");
  const [code,setCode]=useState(""),[preview,setPreview]=useState<WeeklyPreview|null>(null);
  const pending=useRef<{action:"redeem";code:string;idempotencyKey:string}|null>(null),lock=useRef(false);
  useEffect(()=>{
    let alive=true;
    void weeklyRequest<WeeklyOwnerState>(url).then(r=>{if(alive){setData(r);setDraft(r.next);}}).catch(e=>{if(alive)setError(weeklyError(e));});
    return()=>{alive=false;};
  },[url]);
  async function perform(kind:"settings"|"preview"|"redeem"){
    if(lock.current)return;lock.current=true;setBusy(true);setError("");setMessage("");
    try {
      if(kind==="settings" && draft){
        const r=await weeklyRequest<WeeklyOwnerState>(url,{action:"settings",enabled:draft.enabled,prizeKind:draft.prizeKind,discountPercent:draft.prizeKind==="discount"?draft.discountPercent:null,description:draft.description});
        setData(r);setDraft(r.next);setMessage("Kaydedildi. Değişiklik sonraki hafta uygulanacak.");
      } else if(kind==="preview") {
        pending.current=null;setPreview(null);
        setPreview(await weeklyRequest<WeeklyPreview>(url,{action:"preview",code:code.trim().toLowerCase()}));
      } else if(kind==="redeem" && preview) {
        pending.current??={action:"redeem",code:code.trim().toLowerCase(),idempotencyKey:crypto.randomUUID()};
        const r=await weeklyRequest<{duplicate:boolean}>(url,pending.current);
        setMessage(r.duplicate?"Bu işlem zaten onaylanmıştı; tekrar kullanılmadı.":"Lig ödülü kullanıldı.");
        pending.current=null;setPreview(null);setCode("");
      }
    }catch(e){setError(weeklyError(e));}finally{lock.current=false;setBusy(false);}
  }
  return <section className="space-y-4" aria-label="Haftalık rekabet">
    <h2 className="text-xl font-bold">Haftalık rekabet</h2>
    {data?<div className={box}><Terms terms={data.current}/></div>:null}
    {draft?<form className={`${box} space-y-3`} onSubmit={e=>{e.preventDefault();void perform("settings");}}>
      <h3 className="font-bold">{weeklyDate(draft.weekStart)} haftasının ödülü</h3>
      <p className="text-xs">Yalnız haftanın birincisi kazanır. Bu haftanın şartları değişmez.</p>
      <label className="flex items-center gap-2"><input type="checkbox" checked={draft.enabled} onChange={e=>setDraft({...draft,enabled:e.target.checked})}/>Ödül açık</label>
      <label className="block">Ödül türü<select className={input} value={draft.prizeKind} onChange={e=>setDraft({...draft,prizeKind:e.target.value as "product"|"discount",discountPercent:e.target.value==="discount"?10:null})}><option value="product">Ürün hediyesi</option><option value="discount">İndirim</option></select></label>
      {draft.prizeKind==="discount"?<label className="block">İndirim oranı (%)<input className={input} type="number" min={1} max={100} required value={draft.discountPercent??""} onChange={e=>setDraft({...draft,discountPercent:Number(e.target.value)})}/></label>:null}
      <label className="block">Hediye / indirim koşulları<textarea className={input} required maxLength={300} value={draft.description??""} onChange={e=>setDraft({...draft,description:e.target.value})}/></label>
      <button className={`${button} w-full`} disabled={busy}>Sonraki hafta için kaydet</button>
    </form>:!error?<p>Yükleniyor...</p>:null}
    <form className={`${box} space-y-3`} onSubmit={e=>{e.preventDefault();void perform("preview");}}>
      <h3 className="font-bold">Lig ödülü kasa onayı</h3>
      <label className="block">Müşterinin lig ödülü kodu<input className={`${input} font-mono`} autoComplete="off" maxLength={32} value={code} disabled={busy||!!preview} onChange={e=>{setCode(e.target.value);pending.current=null;}}/></label>
      {!preview?<button className={`${button} w-full`} disabled={busy||!/^[0-9a-f]{32}$/i.test(code.trim())}>Ödülü doğrula</button>:<>
        <p className="font-bold">{weeklyPrizeLabel(preview)}</p><p className="text-xs">{weeklyDate(preview.weekStart)} haftası</p>
        <button type="button" className={`${button} w-full`} disabled={busy} onClick={()=>void perform("redeem")}>Ödülü kullandır ve onayla</button>
        <button type="button" className="w-full py-2 underline" disabled={busy} onClick={()=>{setPreview(null);pending.current=null;setCode("");}}>Vazgeç / yeni müşteri</button>
      </>}
    </form>
    {message?<p role="status" className={box}>{message}</p>:null}
    {error?<p role="alert" className={box}>{error}</p>:null}
  </section>;
}
