import "server-only";
import { createHash, createHmac, randomInt } from "node:crypto";
export function createLoyaltyCode() {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}
export function hashLoyaltyCode(code: string, venueSlug: string) {
  if (/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{16}$/.test(code)) return createHash("sha256").update(code).digest("hex");
  const secret = process.env.ECONOMY_COOKIE_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new Error("missing-loyalty-secret");
  return createHmac("sha256", secret).update(`loyalty-code-v2:${venueSlug}:${code}`).digest("hex");
}
