import type { GameRewardScope, PlayPrize } from "@/lib/gameRewards";

export type CashierOperation =
  | { action: "preview"; code: string }
  | { action: "stamp"; code: string; matchId: string; idempotencyKey: string; quantity: number; campaignModel: "PER_ITEM" | "PER_PURCHASE" }
  | { action: "loyalty-reward" | "game-reward"; code: string; matchId: string; idempotencyKey: string; rewardId: string };

export type CashierCustomer = {
  matchId: string;
  customerName: string;
  expiresAt: string;
  loyalty: {
    balance: number;
    stampGoal: number;
    campaignModel: "PER_ITEM" | "PER_PURCHASE";
    availableRewardsCount: number;
    availableRewards: { rewardId: string; rewardDescription: string }[];
  } | null;
  loyaltySettingsMissing: boolean;
  gameRewards: (PlayPrize & { scope: GameRewardScope })[];
};

const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

export function parseCashierOperation(value: unknown): CashierOperation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const { action, code, matchId, idempotencyKey, quantity, campaignModel, rewardId } = input;
  const hasFields = (...fields: string[]) => Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  if (action === "preview" && hasFields("action", "code")) return { action, code };
  if (!uuid(matchId) || !uuid(idempotencyKey)) return null;
  const common = { code, matchId, idempotencyKey };
  if (action === "stamp" && hasFields("action", "code", "matchId", "idempotencyKey", "quantity", "campaignModel") &&
      typeof quantity === "number" && Number.isInteger(quantity) && quantity >= 1 && quantity <= 20 &&
      (campaignModel === "PER_ITEM" || campaignModel === "PER_PURCHASE")) {
    return { action, ...common, quantity, campaignModel };
  }
  if ((action === "loyalty-reward" || action === "game-reward") &&
      hasFields("action", "code", "matchId", "idempotencyKey", "rewardId") && uuid(rewardId)) {
    return { action, ...common, rewardId };
  }
  return null;
}

export async function issueCashierCode(tenantId: string): Promise<{ code: string; expiresAt: string }> {
  const response = await fetch("/api/guest/loyalty/code", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenantId }), signal: AbortSignal.timeout(12_000),
  });
  const result = await response.json();
  if (!response.ok || result.ok !== true) throw new Error(result.reason ?? "loyalty-code-invalid");
  return { code: result.code, expiresAt: result.expiresAt };
}
