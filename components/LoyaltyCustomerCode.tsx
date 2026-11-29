"use client";
import { useEffect, useRef, useState } from "react";
import { useDuel } from "@/components/DuelProvider";
import { loyaltyNotice } from "@/lib/loyaltyCode";

export function LoyaltyCustomerCode({ revision }: { revision: string }) {
  const { tenantId } = useDuel();
  const [issued, setIssued] = useState<{ code: string; expiresAt: string; revision: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const inFlight = useRef(false);
  useEffect(() => {
    if (!issued) return;
    const timer = window.setInterval(() => {
      const time = Date.now(); setNow(time);
      if (time >= Date.parse(issued.expiresAt)) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [issued]);
  async function issue() {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/guest/loyalty/code", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId }), signal: AbortSignal.timeout(12_000) });
      const result = await response.json();
      if (!response.ok || !result.ok) { setMessage(loyaltyNotice(result.reason)); return; }
      setIssued({ code: result.code, expiresAt: result.expiresAt, revision }); setNow(Date.now());
    } catch { setMessage("Kod alınamadı. Bağlantınızı kontrol edip tekrar deneyin."); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const seconds = issued ? Math.max(0, Math.ceil((Date.parse(issued.expiresAt) - now) / 1000)) : 0;
  return (
    <div className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--bg-canvas)] p-4">
      <h2 className="text-sm font-bold text-[var(--text-headline)]">Kasada damga al / ödül kullan</h2>
      <p className="mt-1 text-xs text-[var(--text-body)]">3 dakika geçerli · Tek kullanımlık</p>
      {issued && issued.revision !== revision ? <p role="status" className="mt-3 text-sm font-bold">Kasa işlemi kartına işlendi. Yeni işlem için yeni kod oluştur.</p> : issued && seconds > 0 ? <>
        <p className="mt-4 text-center font-mono text-4xl font-black tracking-[0.15em] text-[var(--text-headline)]" aria-label="Kasa eşleştirme kodu">{issued.code}</p>
        <p className="mt-1 text-center text-xs text-[var(--text-body)]">Kalan süre: {seconds} sn · Bir kullanım</p>
      </> : issued ? <p className="mt-3 text-sm text-[var(--text-body)]">Kodun süresi doldu. Yeni kod oluşturabilirsin.</p> : null}
      <button type="button" disabled={busy || (!!issued && seconds > 170)} onClick={() => void issue()}
        className="mt-3 min-h-12 w-full rounded-xl bg-[var(--btn-primary)] px-3 text-sm font-bold text-[var(--btn-text)] disabled:opacity-50">
        {busy ? "Kod hazırlanıyor..." : issued && seconds > 170 ? `Yeni kod için ${seconds - 170} sn` : issued ? "Yeni kod oluştur" : "Kasa kodu oluştur"}
      </button>
      {message ? <p role="status" className="mt-2 text-sm text-[var(--text-body)]">{message}</p> : null}
    </div>
  );
}
