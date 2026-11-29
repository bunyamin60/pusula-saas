"use client";

import { useEffect, useRef, useState } from "react";
import { Coffee, Gift } from "lucide-react";
import { useDuel } from "@/components/DuelProvider";
import { LoyaltyCustomerCode } from "@/components/LoyaltyCustomerCode";
import { customerLoyaltyError, parseCustomerLoyaltyCard, type LoyaltyCardState } from "@/lib/customerLoyalty";

export function DigitalLoyaltyCard() {
  const { tenantId } = useDuel();
  const [loaded, setLoaded] = useState<{ tenantId: string; state: LoyaltyCardState }>(() => ({ tenantId, state: { status: "loading" } }));
  const refreshRef = useRef<() => void>(() => {});
  useEffect(() => {
    let disposed = false;
    let generation = 0;
    let inFlight = false;
    let controller: AbortController | null = null;
    async function load() {
      const current = ++generation;
      inFlight = true;
      const request = new AbortController(); controller = request;
      const timeout = window.setTimeout(() => request.abort(), 10_000);
      try {
        const response = await fetch(`/api/guest/loyalty/status?tenant=${encodeURIComponent(tenantId)}`, {
          cache: "no-store", credentials: "same-origin", signal: request.signal,
        });
        const result = await response.json();
        if (disposed || current !== generation) return;
        const card = response.ok && result.ok === true ? parseCustomerLoyaltyCard(result.card) : null;
        if (!card || card.venueSlug !== tenantId) {
          setLoaded({ tenantId, state: { status: "error", reason: result.reason ?? "loyalty-read-unavailable" } });
          return;
        }
        setLoaded({ tenantId, state: { status: "ready", card } });
      } catch {
        if (!disposed && current === generation) setLoaded({ tenantId, state: { status: "error", reason: "loyalty-read-unavailable" } });
      } finally {
        window.clearTimeout(timeout);
        if (current === generation) { inFlight = false; controller = null; }
      }
    }
    function refresh(force = false, background = false) {
      if (disposed || (inFlight && !force)) return;
      if (force) controller?.abort();
      if (!background) setLoaded({ tenantId, state: { status: "loading" } });
      void load();
    }
    const onFocus = () => { if (document.visibilityState === "visible") refresh(false, true); };
    const onIdentity = () => refresh(true);
    // Storage is only an invalidation signal, never a source of identity/balance.
    const onStorage = (event: StorageEvent) => { if (event.key === "customer_profile" || event.key === null) refresh(true); };
    refreshRef.current = () => refresh();
    void load();
    // Cross-device cashier operations need no client-provided balance signal.
    const poll = window.setInterval(onFocus, 5000);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("customer-profile-changed", onIdentity);
    window.addEventListener("storage", onStorage);
    return () => {
      disposed = true; generation++; controller?.abort(); refreshRef.current = () => {};
      window.clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("customer-profile-changed", onIdentity);
      window.removeEventListener("storage", onStorage);
    };
  }, [tenantId]);
  const state: LoyaltyCardState = loaded.tenantId === tenantId ? loaded.state : { status: "loading" };
  return <LoyaltyCardView state={state} onRefresh={() => refreshRef.current()} />;
}

export function LoyaltyCardView({ state, onRefresh }: { state: LoyaltyCardState; onRefresh: () => void }) {
  const card = state.status === "ready" ? state.card : null;
  return (
    <section aria-label={card ? `${card.venueName} sadakat kartı` : "Sadakat kartı"}
      className="rounded-3xl border border-[var(--border)] bg-[var(--card-surface)] p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          {card ? <p className="break-words text-sm font-bold text-[var(--text-body)]">{card.venueName}</p> : null}
          <h1 className="mt-1 text-xl font-extrabold text-[var(--text-headline)]">Dijital Sadakat Kartı</h1>
        </div>
        <button type="button" disabled={state.status === "loading"} onClick={onRefresh}
          className="min-h-11 shrink-0 rounded-xl border border-[var(--border)] bg-[var(--bg-canvas)] px-3 text-sm font-bold text-[var(--text-headline)] disabled:opacity-50">
          {state.status === "loading" ? "Yükleniyor..." : state.status === "error" ? "Tekrar dene" : "Bakiyeyi yenile"}
        </button>
      </div>
      {state.status === "loading" ? <p role="status" className="mt-4 text-sm text-[var(--text-body)]">Sadakat bakiyen yükleniyor...</p> : null}
      {state.status === "error" ? <p role="alert" className="mt-4 text-sm leading-relaxed text-[var(--text-body)]">{customerLoyaltyError(state.reason)}</p> : null}
      {card ? <>
        <p className="mt-4 text-lg font-extrabold text-[var(--text-headline)]">{card.stampCount} / {card.stampGoal} damga</p>
        <p className="mt-1 text-xs text-[var(--text-body)]">{card.campaignModel === "PER_ITEM" ? "Ürün başına 1 damga" : "Alışveriş başına 1 damga"}</p>
        <ol aria-label={`${card.stampCount} / ${card.stampGoal} damga`}
          className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-6">
          {Array.from({ length: card.stampGoal }, (_, index) => (
            <li key={index} aria-label={`Damga ${index + 1}: ${index < card.stampCount ? "dolu" : "boş"}`}
              className={`flex aspect-square min-w-0 items-center justify-center rounded-2xl ${index < card.stampCount
                ? "bg-[var(--btn-primary)] text-[var(--btn-text)]"
                : "border-2 border-dashed border-[var(--border)] text-[var(--text-body)]"}`}>
              {index < card.stampCount ? <Coffee className="size-6" aria-hidden /> : <span className="font-bold">{index + 1}</span>}
            </li>
          ))}
        </ol>
        <div className="mt-5 flex items-start gap-3 rounded-2xl bg-[var(--bg-canvas)] p-4">
          <Gift className="mt-0.5 size-5 shrink-0 text-[var(--text-headline)]" aria-hidden />
          <div className="min-w-0"><h2 className="text-sm font-bold text-[var(--text-headline)]">Kazanılacak ödül</h2>
            <p className="mt-1 break-words text-sm text-[var(--text-body)]">{card.rewardDescription}</p></div>
        </div>
        <div className="mt-4 rounded-2xl border border-[var(--border)] p-4">
          <h2 className="text-lg font-extrabold">Kullanılabilir ödüllerin: {card.availableRewardsCount}</h2>
          {card.availableRewardsCount === 0 ? <p className="mt-2 text-sm">Henüz kazanılmış ödülün yok.</p> :
            <ul className="mt-3 space-y-2">{card.availableRewards.map(reward => <li key={reward.rewardId} className="flex gap-2 text-sm font-bold">
              <Gift className="size-5 shrink-0" aria-hidden /><span className="min-w-0 break-words">{reward.rewardDescription}</span>
            </li>)}</ul>}
          {card.hasMore ? <p className="mt-2 text-xs">Diğer ödüllerin de korunuyor; kasada güncel liste görünür.</p> : null}
        </div>
        <LoyaltyCustomerCode revision={`${card.stampCount}:${card.availableRewardsCount}`} />
      </> : null}
    </section>
  );
}
