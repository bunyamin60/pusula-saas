import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { LOYALTY_CODE_ALPHABET } from "@/lib/loyaltyCode";
export function createLoyaltyCode() {
  // 80 bits, uniform base32. Raw codes never go into DB or logs.
  return [...randomBytes(16)].map((byte) => LOYALTY_CODE_ALPHABET[byte & 31]).join("");
}
export function hashLoyaltyCode(code: string) { return createHash("sha256").update(code).digest("hex"); }
