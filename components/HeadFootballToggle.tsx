"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";

export function HeadFootballToggle() {
  const { tenant } = useParams<{ tenant: string }>();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const url = `/api/merchant/headfootball?venue=${encodeURIComponent(tenant)}`;
  useEffect(() => {
    const abort = new AbortController();
    void fetch(url, { cache: "no-store", signal: abort.signal }).then(async r => {
      const data = await r.json(); if (!r.ok || typeof data.enabled !== "boolean") throw Error();
      if (!abort.signal.aborted) setEnabled(data.enabled);
    }).catch(() => { if (!abort.signal.aborted) setError(true); });
    return () => abort.abort();
  }, [url]);
  return <div>
    <button type="button" role="switch" aria-checked={enabled ?? false} disabled={enabled === null || busy} onClick={async () => {
      setBusy(true); setError(false);
      try { const r = await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: !enabled }) });
        const data = await r.json(); if (!r.ok || typeof data.enabled !== "boolean") throw Error(); setEnabled(data.enabled);
      } catch { setError(true); } finally { setBusy(false); }
    }} className="flex min-h-14 w-full items-center justify-between gap-3 rounded-2xl border border-[var(--text-headline)]/10 bg-[var(--bg-canvas)] px-4 py-3 text-left disabled:opacity-50">
      <span><span className="block text-sm font-bold">Kafa Topu</span><span className="block text-xs text-slate-400">Aynı telefonda iki kişi · XP / ödül yok · otomatik kaydedilir</span></span>
      <span className="shrink-0 text-xs font-bold">{busy ? "Kaydediliyor…" : enabled === null ? "Yükleniyor…" : enabled ? "Açık" : "Kapalı"}</span>
    </button>
    {error && <p role="alert" className="mt-2 text-xs text-red-600">Kafa Topu ayarı doğrulanamadı. Sayfayı yenileyip tekrar dene.</p>}
  </div>;
}
