export const GAME_REWARD_LABELS = {
  play: "Süre bazlı ikram",
  overall: "Haftalık genel lig",
  quiz: "Haftalık Quiz birinciliği",
  blockblast: "Haftalık Block Blast birinciliği",
} as const;

export type GameRewardScope = keyof typeof GAME_REWARD_LABELS;
export type GameRewardTerms = {
  enabled: boolean;
  prizeKind: "product" | "discount";
  discountPercent: number | null;
  description: string;
  targetMinutes: number | null;
  validDays: number | null;
  totalQuota: number | null;
  perPlayerLimit: number | null;
};
export type GameRewardSettings = Record<GameRewardScope, {
  current: GameRewardTerms & { configured?: boolean };
  next: GameRewardTerms & { configured?: boolean };
  effectiveWeek: string | null;
}>;

export type PlayPrize = Pick<GameRewardTerms, "prizeKind" | "discountPercent" | "description"> & {
  id: string;
  validUntil: string | null;
};

export function parseGameReward(value: unknown): (GameRewardTerms & { scope: GameRewardScope }) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const keys = ["scope", "enabled", "prizeKind", "discountPercent", "description", "targetMinutes", "validDays", "totalQuota", "perPlayerLimit"];
  if (Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key))) return null;
  const { scope, enabled, prizeKind, discountPercent, description, targetMinutes, validDays, totalQuota, perPlayerLimit } = body;
  const inRange = (number: unknown, max: number): number is number => typeof number === "number" && Number.isInteger(number) && number >= 1 && number <= max;
  if (typeof scope !== "string" || !Object.hasOwn(GAME_REWARD_LABELS, scope) || typeof enabled !== "boolean") return null;
  if (prizeKind !== "product" && prizeKind !== "discount") return null;
  if (prizeKind === "discount" ? !inRange(discountPercent, 100) : discountPercent !== null) return null;
  if (typeof description !== "string" || !description.trim() || description.trim().length > 300) return null;
  if (scope === "play" ? !inRange(targetMinutes, 45) : targetMinutes !== null) return null;
  if ((validDays !== null && !inRange(validDays, 365)) || (totalQuota !== null && !inRange(totalQuota, 100000)) || (perPlayerLimit !== null && !inRange(perPlayerLimit, 1000))) return null;
  return { scope: scope as GameRewardScope, enabled, prizeKind, discountPercent: discountPercent as number | null,
    description: description.trim(), targetMinutes: targetMinutes as number | null, validDays, totalQuota, perPlayerLimit };
}
