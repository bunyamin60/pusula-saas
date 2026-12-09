import { parseCashierOperation } from "@/lib/cashier";
import { hashLoyaltyCode } from "@/lib/loyaltyCodeServer";
import { assertLoyaltyResult, LoyaltyError, loyaltyFailure, loyaltyJSON, merchantLoyaltyContext, requireLoyaltyWrite } from "@/lib/merchantLoyaltyServer";

export async function POST(request: Request) {
  try {
    requireLoyaltyWrite(request);
    const operation = parseCashierOperation(await request.json().catch(() => null));
    if (!operation) throw new LoyaltyError("loyalty-invalid-request", 400);
    const { client, memberId, venueSlug } = await merchantLoyaltyContext(request);
    const { data, error } = await client.rpc("process_cashier_customer_code", {
      p_member: memberId, p_hash: hashLoyaltyCode(operation.code, venueSlug), p_action: operation.action,
      p_match: "matchId" in operation ? operation.matchId : null,
      p_key: "idempotencyKey" in operation ? operation.idempotencyKey : null,
      p_reward: "rewardId" in operation ? operation.rewardId : null,
      p_count: "quantity" in operation ? operation.quantity : null,
      p_model: "campaignModel" in operation ? operation.campaignModel : null,
    });
    if (error) throw error;
    assertLoyaltyResult(data);
    return loyaltyJSON(data);
  } catch (error) {
    return loyaltyFailure(error);
  }
}
