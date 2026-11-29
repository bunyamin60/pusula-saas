import type { CustomerLoyaltyCard } from "@/lib/customerVenueModules";
import { parseLoyaltyRewards } from "@/lib/loyaltyRewards";

export function parseCustomerLoyaltyCard(value: unknown): CustomerLoyaltyCard | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const rewards = parseLoyaltyRewards(row);
  if (!rewards) return null;
  if (typeof row.venueSlug !== "string" || !row.venueSlug ||
      typeof row.venueName !== "string" || !row.venueName.trim() ||
      typeof row.stampGoal !== "number" || !Number.isInteger(row.stampGoal) || row.stampGoal < 1 || row.stampGoal > 30 ||
      typeof row.stampCount !== "number" || !Number.isSafeInteger(row.stampCount) || row.stampCount < 0 ||
      typeof row.hasAccount !== "boolean" || (!row.hasAccount && row.stampCount !== 0) ||
      typeof row.rewardDescription !== "string" || !row.rewardDescription.trim() || row.rewardDescription.length > 500 ||
      (row.campaignModel !== "PER_ITEM" && row.campaignModel !== "PER_PURCHASE") ||
      typeof row.checkedAt !== "string" || !Number.isFinite(Date.parse(row.checkedAt))) return null;
  // Explicit public projection: never forward RPC internals/identity fields.
  return { ...rewards, venueSlug: row.venueSlug, venueName: row.venueName, stampGoal: row.stampGoal,
    stampCount: row.stampCount, hasAccount: row.hasAccount, rewardDescription: row.rewardDescription,
    campaignModel: row.campaignModel, checkedAt: row.checkedAt };
}

export type LoyaltyCardState =
  | { status: "loading" }
  | { status: "error"; reason: string }
  | { status: "ready"; card: CustomerLoyaltyCard };

export function customerLoyaltyError(reason: string): string {
  if (["loyalty-auth-required", "loyalty-player-session-required"].includes(reason)) {
    return "Hesap oturumun doğrulanamadı. Hesabını Google ile yeniden açıp tekrar dene. Misafir hesabında ana ekranı yeniden açabilirsin.";
  }
  if (reason === "loyalty-module-disabled") return "Bu işletmede sadakat şu anda açık değil.";
  if (reason === "loyalty-code-session-required") return "Masa oturumun güncel değil. Ana ekranı yeniden açıp tekrar dene.";
  if (reason === "venue-mismatch") return "Bu kart mevcut işletme oturumunla eşleşmiyor. Ana ekranı yeniden aç.";
  return "Sadakat kartına şu anda ulaşılamıyor. Bakiyen gösterilmedi; bağlantını kontrol edip tekrar dene.";
}
