"use client";
import { useRef, useState, type FormEvent } from "react";
import { loyaltyNotice } from "@/lib/loyaltyCode";
import { MAX_LOYALTY_ITEMS_PER_PURCHASE, parseLoyaltyPurchase, type LoyaltyPurchaseInput } from "@/lib/loyaltyPurchase";
import { parseCashierCustomer, parseRewardRedemption, type LoyaltyCashierCustomer } from "@/lib/loyaltyRewards";

type Receipt = { kind: "stamp"; duplicate: boolean; stamps_awarded: number; balance_after: number }
  | { kind: "reward"; duplicate: boolean; rewardDescription: string };
type Pending = { kind: "stamp"; input: LoyaltyPurchaseInput }
  | { kind: "reward"; input: NonNullable<ReturnType<typeof parseRewardRedemption>> };
const field = "mt-1 min-h-12 w-full rounded-xl border border-[var(--border)] bg-[var(--bg-canvas)] px-3 text-base text-[var(--text-headline)] disabled:opacity-60";
const button = "min-h-12 w-full rounded-xl bg-[var(--btn-primary)] px-4 py-3 text-sm font-bold text-[var(--btn-text)] disabled:opacity-50";

export function MerchantLoyaltyCashier({ tenantId }: { tenantId: string }) {
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<LoyaltyCashierCustomer | null>(null);
  const [action, setAction] = useState<"stamp" | "reward">("stamp");
  const [rewardId, setRewardId] = useState("");
  const [reference, setReference] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [attempted, setAttempted] = useState(false);
  const inFlight = useRef(false);
  const pending = useRef<Pending | null>(null);
  const n = Number(quantity);
  const validQuantity = Number.isInteger(n) && n >= 1 && n <= MAX_LOYALTY_ITEMS_PER_PURCHASE;
  const estimated = validQuantity && preview ? (preview.campaignModel === "PER_ITEM" ? n : 1) : null;
  const selectedReward = preview?.availableRewards.find((reward) => reward.rewardId === rewardId);
  async function post(path: string, body: unknown) {
    const response = await fetch(`/api/merchant/loyalty/${path}?venue=${encodeURIComponent(tenantId)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.reason ?? "failed");
    return result;
  }
  async function lookup(event: FormEvent) {
    event.preventDefault(); if (inFlight.current || attempted) return;
    inFlight.current = true; setBusy(true); setMessage(""); setPreview(null); setConfirmed(false);
    try {
      const customer = parseCashierCustomer(await post("customer", { customerCode: code }));
      if (!customer) throw new Error("loyalty-schema-unavailable");
      setPreview(customer); setRewardId("");
    }
    catch (error) { setMessage(loyaltyNotice(error instanceof Error ? error.message : "failed")); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (inFlight.current || receipt || !preview) return;
    if (!pending.current) {
      if (action === "reward") {
        if (!selectedReward) { setMessage("Kullanılabilir bir ödül seçin."); return; }
        const input = parseRewardRedemption({ customerCode: code, rewardId, redemptionReference: reference,
          ownerConfirmed: confirmed, idempotencyKey: crypto.randomUUID() });
        if (!input) { setMessage("Ödül seçimini, işlem referansını ve açık onayınızı kontrol edin."); return; }
        pending.current = { kind: "reward", input };
      } else {
        const input = parseLoyaltyPurchase({ customerCode: code, purchaseReference: reference, eligibleItemCount: n,
          ownerConfirmed: confirmed, expectedCampaignModel: preview.campaignModel, idempotencyKey: crypto.randomUUID() });
        if (!input) { setMessage("Miktarı, alışveriş referansını ve açık onayınızı kontrol edin."); return; }
        pending.current = { kind: "stamp", input };
      }
    }
    // Freeze the entire first submission. Network/error retries never silently
    // change customer, quantity, reference, confirmation or idempotency key.
    inFlight.current = true; setBusy(true); setAttempted(true); setMessage("");
    try {
      const operation = pending.current;
      const result = await post(operation.kind === "reward" ? "rewards/redeem" : "stamps", operation.input);
      if (operation.kind === "reward") {
        setReceipt({ kind: "reward", duplicate: result.duplicate, rewardDescription: result.rewardDescription });
        // The RPC returns the post-use DB snapshot, not a local subtraction or
        // a second preview with the now-consumed code. Failure is never zero.
        const customer = parseCashierCustomer(result.customer);
        setPreview(customer); setRewardId(""); setConfirmed(false);
        if (!customer) setMessage("Ödül kullanımı kaydedildi; güncel bakiye ve ödüller alınamadı. Yeni kodla yeniden eşleştirin.");
      } else {
        setReceipt({ ...result, kind: "stamp" });
        setPreview({ ...preview, balance: result.balance_after });
      }
    }
    catch (error) { setMessage(loyaltyNotice(error instanceof Error ? error.message : "failed")); }
    finally { inFlight.current = false; setBusy(false); }
  }
  function reset() {
    pending.current = null; setAttempted(false); setReceipt(null); setPreview(null);
    setCode(""); setReference(""); setQuantity("1"); setConfirmed(false); setMessage(""); setRewardId(""); setAction("stamp");
  }
  return (
    <section className="space-y-5" aria-label="Sadakat kasası">
      <div><h1 className="text-xl font-extrabold">Sadakat Kasası</h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--text-body)]">Müşterinin kendi kartından oluşturduğu tek kullanımlık kodu girip hesabını eşleştirin.</p></div>
      <form onSubmit={(event) => void lookup(event)} className="space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--card-surface)] p-4">
        <label className="block text-sm font-bold">Müşteri kodu
          <input className={field} value={code} onChange={(e) => { setCode(e.target.value); setPreview(null); setConfirmed(false); }} maxLength={40}
            placeholder="XXXX XXXX XXXX XXXX" autoComplete="off" spellCheck={false} disabled={busy || attempted} required />
        </label>
        <button className={button} disabled={busy || attempted || !code.trim()}>{busy && !preview ? "Eşleştiriliyor..." : "Müşteriyi eşleştir"}</button>
      </form>
      {preview ? <form onSubmit={(event) => void submit(event)} className="space-y-4 rounded-2xl border border-[var(--border)] bg-[var(--card-surface)] p-4">
        <div><p className="font-bold">{preview.customerName}</p><p className="mt-1 text-sm text-[var(--text-body)]">Mevcut bakiye: {preview.balance} / {preview.stampGoal} damga</p>
          <p className="mt-1 text-sm text-[var(--text-body)]">{preview.campaignModel === "PER_ITEM" ? "Uygun ürün başına 1 damga" : "Alışveriş başına 1 damga"}</p></div>
        <div className="grid grid-cols-2 gap-2" aria-label="Kasa işlemi">
          {(["stamp", "reward"] as const).map((kind) => <button key={kind} type="button" aria-pressed={action === kind}
            disabled={busy || attempted} onClick={() => { setAction(kind); setConfirmed(false); setMessage(""); }}
            className={`min-h-12 rounded-xl border border-[var(--border)] px-3 text-sm font-bold disabled:opacity-50 ${action === kind ? "bg-[var(--bg-canvas)]" : ""}`}>
            {kind === "stamp" ? "Damga ver" : "Ödül kullan"}
          </button>)}
        </div>
        {action === "stamp" ? <label className="block text-sm font-bold">Uygun ürün adedi (1–20)
          <input className={field} type="number" min={1} max={20} step={1} inputMode="numeric" required value={quantity}
            disabled={busy || attempted} onChange={(e) => { setQuantity(e.target.value); setConfirmed(false); }} />
        </label> : <fieldset className="space-y-2" disabled={busy || attempted}>
          <legend className="mb-2 text-sm font-bold">Kullanılabilir ödüller: {preview.availableRewardsCount}</legend>
          {preview.availableRewards.length === 0 ? <p className="text-sm text-[var(--text-body)]">Kullanılabilir ödül yok.</p> :
            preview.availableRewards.map((reward) => <label key={reward.rewardId} className="flex items-start gap-3 rounded-xl border border-[var(--border)] p-3 text-sm">
              <input type="radio" name="loyalty-reward" value={reward.rewardId} checked={rewardId === reward.rewardId}
                disabled={busy || attempted} className="mt-1 size-5 shrink-0"
                onChange={() => { setRewardId(reward.rewardId); setConfirmed(false); }} />
              <span className="min-w-0 break-words"><span className="font-bold">{reward.rewardDescription}</span>
                <span className="mt-1 block text-xs text-[var(--text-body)]">Kazanıldığı hedef: {reward.stampGoal} damga · {new Date(reward.earnedAt).toLocaleDateString("tr-TR")}</span></span>
            </label>)}
          {preview.hasMore ? <p className="text-xs text-[var(--text-body)]">İlk 50 ödül gösteriliyor. Kullanım sonrası liste yenilenir; diğer ödüller korunur.</p> : null}
        </fieldset>}
        <label className="block text-sm font-bold">{action === "stamp" ? "Alışveriş referansı / fiş no" : "Ödül kullanım referansı"}
          <input className={field} value={reference} maxLength={120} required disabled={busy || attempted}
            onChange={(e) => { setReference(e.target.value); setConfirmed(false); }} />
        </label>
        {action === "stamp" ? <p className="rounded-xl bg-[var(--bg-canvas)] p-3 text-center text-lg font-extrabold">Verilecek: {estimated ?? "—"} damga</p> :
          <p className="rounded-xl bg-[var(--bg-canvas)] p-3 text-sm">{selectedReward ? `Kullanılacak: ${selectedReward.rewardDescription}` : "Kullanılacak ödülü seçin."} Damga bakiyesi tekrar düşülmez.</p>}
        <label className="flex items-start gap-3 text-sm leading-relaxed">
          <input type="checkbox" className="mt-1 size-5 shrink-0" checked={confirmed} disabled={busy || attempted}
            onChange={(e) => setConfirmed(e.target.checked)} />
          <span>{action === "stamp" ? <>Alışverişi ve uygun ürün adedini kontrol ettim; {estimated ?? "—"} damga verilmesini onaylıyorum. Adet benim beyanımdır; POS/fiş otomatik doğrulaması yapılmaz.</> :
            <>Müşteriyi ve seçilen ödülü kontrol ettim; {selectedReward?.rewardDescription ?? "seçilen ödülün"} kullanılmış olarak kaydedilmesini onaylıyorum.</>}</span>
        </label>
        {!receipt ? <button className={button} disabled={busy || (!attempted && (!confirmed || !(action === "stamp" ? validQuantity : selectedReward) || !reference.trim()))}>
          {busy ? "İşleniyor..." : attempted ? "Aynı işlemi tekrar gönder" : action === "stamp" ? "Onayla ve damga ver" : "Onayla ve ödülü kullan"}
        </button> : null}
      </form> : null}
      {message ? <p role="alert" className="rounded-xl border border-[var(--border)] p-3 text-sm">{message}</p> : null}
      {receipt?.kind === "stamp" ? <p role="status" className="rounded-xl bg-[var(--card-surface)] p-4 text-sm font-bold">{receipt.duplicate
        ? "İşlem zaten kayıtlı; ikinci kez damga eklenmedi."
        : `${receipt.stamps_awarded} damga eklendi.`} İşlem sonrası bakiye: {receipt.balance_after}.</p> : null}
      {receipt?.kind === "reward" ? <p role="status" className="rounded-xl bg-[var(--card-surface)] p-4 text-sm font-bold">{receipt.duplicate
        ? "İşlem zaten kayıtlı; ödül ikinci kez kullanılmadı." : `Ödül kullanımı kaydedildi: ${receipt.rewardDescription}.`}
        {preview ? <> Güncel bakiye: {preview.balance} damga. Kalan ödül: {preview.availableRewardsCount}.</> : null} Yeni işlem için yeni müşteri kodu gerekir.</p> : null}
      {attempted ? <button type="button" disabled={busy} onClick={reset} className="min-h-12 w-full rounded-xl border border-[var(--border)] px-4 text-sm font-bold">Yeni eşleştirme</button> : null}
    </section>
  );
}
