"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { weeklyDate, weeklyError, weeklyPrizeLabel, weeklyRequest, type WeeklyCustomerState, type WeeklyPreview, type WeeklyTerms } from "@/lib/weeklyPrizes";
import { GAME_REWARD_LABELS } from "@/lib/gameRewards";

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
    {data?.games && Object.entries(data.games).map(([scope, terms]) => terms.enabled && <p key={scope} className="text-sm font-bold">
      {scope === "quiz" ? GAME_REWARD_LABELS.quiz : GAME_REWARD_LABELS.blockblast} · {weeklyPrizeLabel(terms)}
    </p>)}
    {error ? <p role="alert" className="text-sm">{error} <button onClick={()=>void refresh().catch(e=>setError(weeklyError(e)))} className="underline">Yenile</button></p>:null}
    {data?.prizes.map(p=><div key={p.id} className={box}>
      <p className="font-bold">{GAME_REWARD_LABELS[p.scope ?? "overall"]}</p>
      <p>{weeklyPrizeLabel(p)}</p>
      <p className="text-xs">{p.redeemed ? "Kullanıldı" : p.expired ? "Süresi doldu" : p.weekStart ? `${weeklyDate(p.weekStart)} haftası · 1. sıra` : "Kullanılabilir"}</p>
      {p.validUntil && <p className="text-xs">Son kullanım {weeklyDate(p.validUntil)}</p>}
      {!p.redeemed && !p.expired ? <button disabled={busy} className={`${button} mt-2 w-full`} onClick={()=>void issue(p.id)}>Ödül kasa kodu</button>:null}
      {code?.prizeId===p.id && !p.expired && !p.redeemed ? <div className="mt-2 break-all rounded-xl bg-[var(--bg-canvas)] p-3"><p className="font-mono text-lg font-bold select-all">{code.code}</p><p className="text-xs">Kod {weeklyDate(code.expiresAt)} saatine kadar geçerli.</p></div>:null}
    </div>)}
  </div>;
}

export function MerchantGameRewardCashier({tenantId}:{tenantId:string}) {
  const url=`/api/merchant/weekly-prizes?venue=${encodeURIComponent(tenantId)}`;
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[message,setMessage]=useState("");
  const [code,setCode]=useState(""),[preview,setPreview]=useState<WeeklyPreview|null>(null);
  const pending=useRef<{action:"redeem";code:string;idempotencyKey:string}|null>(null),lock=useRef(false);
  async function perform(kind:"preview"|"redeem"){
    if(lock.current)return;lock.current=true;setBusy(true);setError("");setMessage("");
    try {
      if(kind==="preview") {
        pending.current=null;setPreview(null);
        setPreview(await weeklyRequest<WeeklyPreview>(url,{action:"preview",code:code.trim().toLowerCase()}));
      } else if(kind==="redeem" && preview) {
        pending.current??={action:"redeem",code:code.trim().toLowerCase(),idempotencyKey:crypto.randomUUID()};
        const r=await weeklyRequest<{duplicate:boolean}>(url,pending.current);
        setMessage(r.duplicate?"Bu işlem zaten onaylanmıştı.":"Oyun ödülü kullanıldı.");
        pending.current=null;setPreview(null);setCode("");
      }
    }catch(e){setError(weeklyError(e));}finally{lock.current=false;setBusy(false);}
  }
  return <section className="space-y-4" aria-label="Oyun ödülü kasa onayı">
    <form className={`${box} space-y-3`} onSubmit={e=>{e.preventDefault();void perform("preview");}}>
      <h3 className="font-bold">Oyun ödülü kasa onayı</h3>
      <label className="block">Müşterinin oyun ödülü kodu<input className={`${input} font-mono`} autoComplete="off" maxLength={32} value={code} disabled={busy||!!preview} onChange={e=>{setCode(e.target.value);pending.current=null;}}/></label>
      {!preview?<button className={`${button} w-full`} disabled={busy||!/^[0-9a-f]{32}$/i.test(code.trim())}>Ödülü doğrula</button>:<>
        <p className="font-bold">{weeklyPrizeLabel(preview)}</p><p className="text-xs">{GAME_REWARD_LABELS[preview.scope ?? "overall"]}</p>
        <button type="button" className={`${button} w-full`} disabled={busy} onClick={()=>void perform("redeem")}>Ödülü kullandır ve onayla</button>
        <button type="button" className="w-full py-2 underline" disabled={busy} onClick={()=>{setPreview(null);pending.current=null;setCode("");}}>Vazgeç / yeni müşteri</button>
      </>}
    </form>
    {message?<p role="status" className={box}>{message}</p>:null}
    {error?<p role="alert" className={box}>{error}</p>:null}
  </section>;
}
