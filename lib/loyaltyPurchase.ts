import { normalizeLoyaltyCode } from "@/lib/loyaltyCode";
// Keep aligned with the DB quantity constraint and earning RPC (1..20).
export const MAX_LOYALTY_ITEMS_PER_PURCHASE = 20;

export type LoyaltyPurchaseInput = {
  customerCode: string;
  expectedCampaignModel: "PER_ITEM" | "PER_PURCHASE";
  idempotencyKey: string;
  purchaseReference: string;
  eligibleItemCount: number;
  ownerConfirmed: true;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = new Set(["customerCode", "expectedCampaignModel", "idempotencyKey", "purchaseReference", "eligibleItemCount", "ownerConfirmed"]);

export function parseLoyaltyPurchase(body: unknown): LoyaltyPurchaseInput | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as Record<string, unknown>;
  const customerCode = normalizeLoyaltyCode(row.customerCode);
  if (Object.keys(row).some((key) => !FIELDS.has(key)) ||
      !customerCode || (row.expectedCampaignModel !== "PER_ITEM" && row.expectedCampaignModel !== "PER_PURCHASE") ||
      typeof row.idempotencyKey !== "string" || !UUID.test(row.idempotencyKey) ||
      typeof row.purchaseReference !== "string" ||
      row.purchaseReference.trim().length < 1 || row.purchaseReference.trim().length > 120 ||
      typeof row.eligibleItemCount !== "number" || !Number.isSafeInteger(row.eligibleItemCount) ||
      row.eligibleItemCount < 1 || row.eligibleItemCount > MAX_LOYALTY_ITEMS_PER_PURCHASE ||
      row.ownerConfirmed !== true) return null;
  return {
    customerCode,
    expectedCampaignModel: row.expectedCampaignModel,
    idempotencyKey: row.idempotencyKey,
    purchaseReference: row.purchaseReference.trim(),
    eligibleItemCount: row.eligibleItemCount,
    ownerConfirmed: true,
  };
}
