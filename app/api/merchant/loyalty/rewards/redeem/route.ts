import { parseRewardRedemption } from "@/lib/loyaltyRewards";
import { hashLoyaltyCode } from "@/lib/loyaltyCodeServer";
import { LoyaltyError, loyaltyFailure, loyaltyJSON, assertLoyaltyResult, merchantLoyaltyContext, requireLoyaltyWrite } from "@/lib/merchantLoyaltyServer";

export async function POST(request: Request) {
  try {
    requireLoyaltyWrite(request);
    const {client,memberId,venueSlug}=await merchantLoyaltyContext(request);
    const input=parseRewardRedemption(await request.json().catch(()=>null));
    if(!input) throw new LoyaltyError("loyalty-invalid-redemption",400);
    const {data,error}=await client.rpc("redeem_loyalty_reward_with_code",{
      p_venue_member_id:memberId,p_code_hash:hashLoyaltyCode(input.customerCode, venueSlug),p_reward_id:input.rewardId,
      p_idempotency_key:input.idempotencyKey,p_redemption_reference:input.customerCode.length===6?"redemption:"+input.idempotencyKey:input.redemptionReference,
    });
    if(error) throw error;
    assertLoyaltyResult(data);
    return loyaltyJSON(data);
  } catch(error) { return loyaltyFailure(error); }
}
