import { parseLoyaltyPurchase } from "@/lib/loyaltyPurchase";
import { hashLoyaltyCode } from "@/lib/loyaltyCodeServer";
import { LoyaltyError, loyaltyFailure, loyaltyJSON, assertLoyaltyResult, merchantLoyaltyContext, requireLoyaltyWrite } from "@/lib/merchantLoyaltyServer";
export async function POST(request: Request) {
  try {
    requireLoyaltyWrite(request);
    const { client, memberId, venueSlug } = await merchantLoyaltyContext(request);
    let body: unknown;
    try { body = await request.json(); } catch { throw new LoyaltyError("invalid-purchase", 400); }
    const purchase = parseLoyaltyPurchase(body);
    if (!purchase) throw new LoyaltyError("invalid-purchase", 400);
    const { data, error } = await client.rpc("award_loyalty_stamp_with_code", {
      p_venue_member_id: memberId, p_code_hash: hashLoyaltyCode(purchase.customerCode, venueSlug),
      p_idempotency_key: purchase.idempotencyKey, p_purchase_reference: purchase.customerCode.length === 6 ? "purchase:" + purchase.idempotencyKey : purchase.purchaseReference,
      p_eligible_item_count: purchase.eligibleItemCount, p_expected_campaign_model: purchase.expectedCampaignModel,
    });
    if (error) throw error;
    assertLoyaltyResult(data);
    return loyaltyJSON(data);
  } catch (error) { return loyaltyFailure(error); }
}
