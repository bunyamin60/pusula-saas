export type WeeklyTerms = {
  weekStart: string;
  enabled: boolean;
  prizeKind: "product" | "discount";
  discountPercent: number | null;
  description: string | null;
  endsAt?: string;
};
import type { GameRewardScope, GameRewardTerms } from "@/lib/gameRewards";

export type WeeklyPrize = {
  id: string; weekStart: string | null; prizeKind: "product" | "discount";
  discountPercent: number | null; description: string; redeemed: boolean;
  scope?: GameRewardScope; validUntil?: string | null; expired?: boolean;
};
export type WeeklyOwnerState = { current: WeeklyTerms; next: WeeklyTerms };
export type WeeklyCustomerState = { current: WeeklyTerms; prizes: WeeklyPrize[]; games?: Record<"quiz" | "blockblast", GameRewardTerms> };
export type WeeklyPreview = { description: string; prizeKind: "product" | "discount"; discountPercent: number | null; weekStart: string | null; expiresAt: string; scope?: GameRewardScope; validUntil?: string | null };
export function weeklyPrizeLabel(terms: Pick<WeeklyTerms,"prizeKind"|"discountPercent"|"description">) {
  return terms.prizeKind === "discount" ? `%${terms.discountPercent} indirim · ${terms.description}` : terms.description ?? "Ödül yok";
}
export function weeklyDate(value: string) {
  return new Date(value.length === 10 ? `${value}T00:00:00+03:00` : value).toLocaleString("tr-TR", {
    timeZone: "Europe/Istanbul", day: "numeric", month: "long", ...(value.length === 10 ? {} : { hour: "2-digit", minute: "2-digit" }),
  });
}
export type WeeklyAction = { action:"settings"; enabled:boolean; prizeKind:"product"|"discount"; discountPercent:number|null; description:string }
  | { action:"preview"; code:string } | { action:"redeem"; code:string; idempotencyKey:string };
export function parseWeeklyAction(value: unknown): WeeklyAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const b = value as Record<string, unknown>;
  const exact = (keys: string[]) => Object.keys(b).length === keys.length && keys.every(k => k in b);
  if (b.action === "settings" && exact(["action","enabled","prizeKind","discountPercent","description"]) &&
    typeof b.enabled === "boolean" && (b.prizeKind === "product" || b.prizeKind === "discount") &&
    typeof b.description === "string" && b.description.trim().length > 0 && b.description.trim().length <= 300 &&
    (b.prizeKind === "product" ? b.discountPercent === null : typeof b.discountPercent === "number" && Number.isInteger(b.discountPercent) && b.discountPercent >= 1 && b.discountPercent <= 100)) {
    return { action: "settings" as const, enabled: b.enabled, prizeKind: b.prizeKind, discountPercent: b.discountPercent as number | null, description: b.description.trim() };
  }
  if ((b.action === "preview" || b.action === "redeem") && typeof b.code === "string" && /^[0-9a-f]{32}$/i.test(b.code) &&
      exact(b.action === "preview" ? ["action","code"] : ["action","code","idempotencyKey"]) &&
      (b.action === "preview" || typeof b.idempotencyKey === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(b.idempotencyKey))) {
    return b.action === "preview" ? { action:"preview", code:b.code.toLowerCase() }
      : { action:"redeem", code:b.code.toLowerCase(), idempotencyKey:b.idempotencyKey as string };
  }
  return null;
}
export async function weeklyRequest<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, { cache: "no-store", credentials: "same-origin", ...(body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : {}) });
  const data = await r.json();
  if (!r.ok || data?.ok !== true) throw new Error(data?.reason ?? "weekly-unavailable");
  return data as T;
}
export function weeklyError(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  const messages: Record<string,string> = {
    "weekly-invalid-code": "Kod geçersiz veya süresi dolmuş. Müşteriden yeni lig ödülü kodu isteyin.",
    "weekly-prize-used": "Bu lig ödülü zaten kullanıldı.",
    "weekly-prize-expired": "Bu ödülün geçerlilik süresi doldu.",
    "weekly-games-required": "Haftalık lig için oyun paketi gerekli.",
    "weekly-session-required": "Bu işletmenin masa QR'ından yeniden giriş yapın.",
    "weekly-player-auth-required": "Hesabınızı Google ile yeniden doğrulayın.",
    "weekly-code-throttled": "Yeni kod için birkaç saniye bekleyin.",
    "weekly-idempotency-conflict": "İşlem bilgileri değişti. Kodu yeniden doğrulayın.",
  };
  return messages[code] ?? "Haftalık lig işlemi şu anda tamamlanamıyor. Tekrar deneyin.";
}
