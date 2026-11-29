import { normalizeLoyaltyCode } from "@/lib/loyaltyCode";
import { hashLoyaltyCode } from "@/lib/loyaltyCodeServer";
import { LoyaltyError, loyaltyFailure, loyaltyJSON, assertLoyaltyResult, merchantLoyaltyContext, requireLoyaltyWrite } from "@/lib/merchantLoyaltyServer";
export async function POST(request: Request) {
  try {
    requireLoyaltyWrite(request);
    const { client, memberId, venueSlug } = await merchantLoyaltyContext(request);
    const body = await request.json().catch(() => null);
    const code = normalizeLoyaltyCode(body?.customerCode);
    if (!code || !body || Object.keys(body).length !== 1) throw new LoyaltyError("loyalty-code-invalid", 400);
    const { data, error } = await client.rpc("preview_loyalty_customer_code", { p_venue_member_id: memberId, p_code_hash: hashLoyaltyCode(code, venueSlug) });
    if (error) throw error;
    assertLoyaltyResult(data);
    return loyaltyJSON(data);
  } catch (error) { return loyaltyFailure(error); }
}
