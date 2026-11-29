import { parseLoyaltyPurchase } from "@/lib/loyaltyPurchase";
import { hashLoyaltyCode } from "@/lib/loyaltyCodeServer";
import { LoyaltyError, loyaltyFailure, loyaltyJSON, merchantLoyaltyContext, requireLoyaltyWrite } from "@/lib/merchantLoyaltyServer";
export async function POST(request: Request) {
  try {
    requireLoyaltyWrite(request);
    const { client, memberId } = await merchantLoyaltyContext(request);
    let body: unknown;
    try { body = await request.json(); } catch { throw new LoyaltyError("invalid-purchase", 400); }
    const purchase = parseLoyaltyPurchase(body);
    if (!purchase) throw new LoyaltyError("invalid-purchase", 400);
    const { data, error } = await client.rpc("award_loyalty_stamp_with_code", {
      p_venue_member_id: memberId, p_code_hash: hashLoyaltyCode(purchase.customerCode),
      p_idempotency_key: purchase.idempotencyKey, p_purchase_reference: purchase.purchaseReference,
      p_eligible_item_count: purchase.eligibleItemCount, p_expected_campaign_model: purchase.expectedCampaignModel,
    });
    if (error) throw error;
    if (!data || data.ok !== true) throw new Error("invalid-result");
    return loyaltyJSON(data);
  } catch (error) { return loyaltyFailure(error); }
}
