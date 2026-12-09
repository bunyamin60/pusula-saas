"use client";

import { useRef, useState, type FormEvent } from "react";
import type { CashierCustomer, CashierOperation } from "@/lib/cashier";
import { GAME_REWARD_LABELS } from "@/lib/gameRewards";
import { loyaltyNotice } from "@/lib/loyaltyCode";
import { weeklyDate, weeklyPrizeLabel } from "@/lib/weeklyPrizes";

type Mutation = Exclude<CashierOperation, { action: "preview" }>;
type Reward = { id: string; action: "loyalty-reward" | "game-reward"; label: string; description: string; validUntil?: string | null };
type Receipt = { customer: CashierCustomer; duplicate?: boolean; stamps_awarded?: number };
const button = "min-h-12 w-full rounded-xl bg-[var(--btn-primary)] px-4 py-3 font-bold text-[var(--btn-text)] disabled:opacity-50";

export function MerchantCashier({ tenantId }: { tenantId: string }) {
  const [code, setCode] = useState("");
  const [customer, setCustomer] = useState<CashierCustomer | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [selected, setSelected] = useState<Reward | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Mutation | null>(null);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const inFlight = useRef(false);
  const loyalty = customer?.loyalty;
  const rewards: Reward[] = [
    ...(loyalty?.availableRewards.map(reward => ({ id: reward.rewardId, action: "loyalty-reward" as const,
      label: "Sadakat", description: reward.rewardDescription })) ?? []),
    ...(customer?.gameRewards.map(reward => ({ id: reward.id, action: "game-reward" as const,
      label: GAME_REWARD_LABELS[reward.scope], description: weeklyPrizeLabel(reward), validUntil: reward.validUntil })) ?? []),
  ];

  function reset() {
    setCode(""); setCustomer(null); setQuantity(1); setSelected(null);
    setPending(null); setReceipt(""); setError("");
  }

  async function send(operation: CashierOperation) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    if (operation.action !== "preview") setPending(operation);
    try {
      const response = await fetch(`/api/merchant/cashier?venue=${encodeURIComponent(tenantId)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
        body: JSON.stringify(operation), signal: AbortSignal.timeout(15_000),
      });
      const data = await response.json();
      if (!response.ok || data.ok !== true) {
        if (response.status < 500 && ![429, 409].includes(response.status)) setPending(null);
        throw new Error(data.reason ?? "failed");
      }
      const result = data as Receipt;
      setCustomer(result.customer);
      setPending(null);
      if (operation.action === "preview") return;
      setReceipt(result.duplicate ? "İşlem daha önce tamamlandı." : operation.action === "stamp"
        ? `${result.stamps_awarded} damga verildi.` : "Ödül kullanıldı.");
    } catch (error) {
      setError(loyaltyNotice(error instanceof Error ? error.message : "failed"));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (code.length === 6) void send({ action: "preview", code });
  }

  function confirm(action: "stamp" | "reward") {
    if (!customer || pending || receipt || busy) return;
    const common = { code, matchId: customer.matchId, idempotencyKey: crypto.randomUUID() };
    if (action === "stamp" && loyalty) void send({ action, ...common, quantity, campaignModel: loyalty.campaignModel });
    if (action === "reward" && selected) void send({ action: selected.action, ...common, rewardId: selected.id });
  }

  return <section aria-label="Birleşik kasa" className="mx-auto max-w-2xl space-y-4">
    <h2 className="text-xl font-bold">Kasa</h2>
    {!customer && <form onSubmit={lookup} className="space-y-3">
      <label className="block font-bold">Müşteri kodu
        <input className="mt-2 min-h-12 w-full rounded-xl border bg-[var(--bg-canvas)] px-3 text-center font-mono text-2xl tracking-widest"
          inputMode="numeric" pattern="[0-9]{6}" autoComplete="off" maxLength={6} required placeholder="000000"
          disabled={busy} value={code} onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} />
      </label>
      <button className={button} disabled={busy || code.length !== 6}>{busy ? "Eşleştiriliyor…" : "Müşteriyi eşleştir"}</button>
    </form>}
    {customer && <div className="space-y-3 rounded-2xl border border-[var(--border)] p-4">
      <h3 className="break-words text-lg font-bold">{customer.customerName}</h3>
      {loyalty && <p>{loyalty.balance} / {loyalty.stampGoal} damga</p>}
      {customer.loyaltySettingsMissing && <p className="text-sm">Sadakat kampanyası ayarlanmamış.</p>}
      {!receipt && !pending && <>
        {loyalty && <div className="space-y-2 border-t border-[var(--border)] pt-3">
          {loyalty.campaignModel === "PER_ITEM" ? <div className="flex items-center justify-between gap-2">
            <span>Uygun ürün adedi</span>
            <div className="flex items-center gap-3">
              <button type="button" aria-label="Ürün azalt" disabled={busy || quantity <= 1} onClick={() => setQuantity(n => n - 1)} className="size-11 rounded-lg border disabled:opacity-50">−</button>
              <output aria-label="Ürün adedi">{quantity}</output>
              <button type="button" aria-label="Ürün artır" disabled={busy || quantity >= 20} onClick={() => setQuantity(n => n + 1)} className="size-11 rounded-lg border disabled:opacity-50">+</button>
            </div>
          </div> : <p className="text-sm">Alışveriş başına 1 damga</p>}
          <button type="button" className={button} disabled={busy} onClick={() => confirm("stamp")}>
            {loyalty.campaignModel === "PER_ITEM" ? quantity : 1} damga ver
          </button>
        </div>}
        <fieldset disabled={busy} className="space-y-2 border-t border-[var(--border)] pt-3">
          <legend className="font-bold">Kullanılabilir ödüller</legend>
          {rewards.length === 0 && <p className="text-sm">Kullanılabilir ödül yok.</p>}
          {rewards.map(reward => <label key={`${reward.action}:${reward.id}`} className="flex min-h-12 items-center gap-3 rounded-xl border border-[var(--border)] p-3">
            <input type="radio" name="reward" checked={selected?.id === reward.id && selected.action === reward.action} onChange={() => setSelected(reward)} />
            <span className="min-w-0 break-words"><span className="block text-xs">{reward.label}</span><strong>{reward.description}</strong>
              {reward.validUntil && <span className="block text-xs">Son kullanım {weeklyDate(reward.validUntil)}</span>}
            </span>
          </label>)}
          {loyalty && loyalty.availableRewardsCount > loyalty.availableRewards.length && <p className="text-xs">İlk {loyalty.availableRewards.length} sadakat ödülü gösteriliyor.</p>}
          {rewards.length > 0 && <button type="button" className={button} disabled={!selected || busy} onClick={() => confirm("reward")}>Seçilen ödülü kullan</button>}
        </fieldset>
      </>}
    </div>}
    {error && <p role="alert" className="rounded-xl border p-3 text-sm">{error}</p>}
    {receipt && <p role="status" className="rounded-xl bg-[var(--card-surface)] p-4 font-bold">{receipt} Yeni işlem için yeni kod isteyin.</p>}
    {pending && <button type="button" className={button} disabled={busy} onClick={() => void send(pending)}>{busy ? "İşleniyor…" : "Aynı işlemi tekrar dene"}</button>}
    {customer && <button type="button" disabled={busy} onClick={reset} className="min-h-12 w-full rounded-xl border font-bold">Yeni müşteri / işlem</button>}
  </section>;
}
