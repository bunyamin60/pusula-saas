"use client";

import { useEffect, useState, type FormEvent } from "react";
import { GAME_REWARD_LABELS, type GameRewardScope, type GameRewardSettings, type GameRewardTerms } from "@/lib/gameRewards";
import { weeklyDate, weeklyError, weeklyPrizeLabel, weeklyRequest } from "@/lib/weeklyPrizes";

const field = "mt-1 min-h-11 w-full rounded-xl border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2";

export function MerchantGameRewards({ tenantId }: { tenantId: string }) {
  const url = `/api/merchant/game-rewards?venue=${encodeURIComponent(tenantId)}`;
  const [settings, setSettings] = useState<GameRewardSettings>();
  const [selected, setSelected] = useState<GameRewardScope>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    void weeklyRequest<{ campaigns: GameRewardSettings }>(url).then(result => {
      if (active) setSettings(result.campaigns);
    }).catch(error => {
      if (active) setError(weeklyError(error));
    });
    return () => { active = false; };
  }, [url]);

  async function save(scope: GameRewardScope, terms: GameRewardTerms) {
    setNotice("");
    const result = await weeklyRequest<{ campaigns: GameRewardSettings }>(url, { scope, ...terms });
    setSettings(result.campaigns);
    setSelected(undefined);
    setNotice(scope === "play" ? "İkram ayarları kaydedildi." : "Ödül sonraki hafta için kaydedildi.");
  }

  return <section className="mx-auto max-w-3xl space-y-4" aria-label="Oyun ödülleri">
    <h2 className="text-xl font-bold">Oyun ödülleri</h2>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!settings && !error && <p>Ödüller yükleniyor…</p>}
    {settings && <ul className="grid gap-3 sm:grid-cols-2">
      {(Object.keys(GAME_REWARD_LABELS) as GameRewardScope[]).map(scope => {
        const { current, next, effectiveWeek } = settings[scope];
        return <li key={scope} className="space-y-2 rounded-2xl border border-[var(--border)] bg-[var(--card-surface)] p-4">
          <h3 className="font-bold">{GAME_REWARD_LABELS[scope]}</h3>
          <p className="text-sm">{scope === "play" && !current.configured ? "Mevcut ikram ayarları" : current.enabled ? weeklyPrizeLabel(current) : "Kapalı"}</p>
          {effectiveWeek && <p className="text-xs">{weeklyDate(effectiveWeek)} haftası · {next.enabled ? weeklyPrizeLabel(next) : "Kapalı"}</p>}
          <button type="button" aria-expanded={selected === scope} className="min-h-11 text-sm font-bold underline" onClick={() => setSelected(selected === scope ? undefined : scope)}>
            {selected === scope ? "Kapat" : `${GAME_REWARD_LABELS[scope]} ayarları`}
          </button>
          {selected === scope && <RewardForm scope={scope} terms={scope === "play" && !next.configured ? { ...next, enabled: true } : next} onSave={save} />}
        </li>;
      })}
    </ul>}
  </section>;
}

function RewardForm({ scope, terms, onSave }: {
  scope: GameRewardScope;
  terms: GameRewardTerms;
  onSave: (scope: GameRewardScope, terms: GameRewardTerms) => Promise<void>;
}) {
  const [kind, setKind] = useState(terms.prizeKind);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const number = (name: string) => form.get(name) ? Number(form.get(name)) : null;
    setBusy(true);
    setError("");
    try {
      await onSave(scope, {
        enabled: form.has("enabled"), prizeKind: kind, discountPercent: number("discountPercent"),
        description: String(form.get("description") ?? "").trim(), targetMinutes: number("targetMinutes"),
        validDays: number("validDays"), totalQuota: number("totalQuota"), perPlayerLimit: number("perPlayerLimit"),
      });
    } catch (error) {
      setError(weeklyError(error));
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={submit} className="space-y-3 text-sm">
    <fieldset disabled={busy} className="space-y-3">
      <label className="flex min-h-11 items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={terms.enabled} /> Ödül açık</label>
      <label className="block">Ödül türü<select className={field} value={kind} onChange={event => setKind(event.target.value as GameRewardTerms["prizeKind"])}>
        <option value="product">Ürün hediyesi</option><option value="discount">Yüzde indirim</option>
      </select></label>
      {kind === "discount" && <NumberField name="discountPercent" label="İndirim (%)" value={terms.discountPercent ?? 10} max={100} required />}
      <label className="block">Ödül açıklaması<input className={field} name="description" required maxLength={300} defaultValue={terms.description || (scope === "play" ? "Oyun süresi ikramı" : "")} /></label>
      {scope === "play" && <NumberField name="targetMinutes" label="Oyun süresi (dakika)" value={terms.targetMinutes ?? 20} max={45} required />}
      <NumberField name="validDays" label="Geçerlilik (gün)" value={terms.validDays} max={365} />
      <NumberField name="totalQuota" label="Toplam ödül kotası" value={terms.totalQuota} max={100000} />
      <NumberField name="perPlayerLimit" label="Kişi başına limit" value={terms.perPlayerLimit ?? (scope === "play" ? 1 : null)} max={1000} required={scope === "play"} />
      <p className="text-xs">{scope === "play" ? "Yeni ayarlar yeni ilerleme başlatır. Kazanılmış haklar korunur." : "Değişiklikler sonraki haftadan itibaren geçerli. Kotalar bu ayarlar değişene kadar birikir."}</p>
      <button type="submit" className="btn-primary min-h-11 w-full">{busy ? "Kaydediliyor…" : scope === "play" ? "İkramı kaydet" : "Sonraki hafta için kaydet"}</button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </form>;
}

function NumberField({ name, label, value, max, required }: { name: string; label: string; value: number | null; max: number; required?: boolean }) {
  return <label className="block">{label}<input className={field} name={name} type="number" min={1} max={max} step={1} required={required} defaultValue={value ?? ""} placeholder={required ? undefined : "Sınırsız"} /></label>;
}
