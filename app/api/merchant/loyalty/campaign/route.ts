import { parseLoyaltyCampaign } from "@/lib/loyaltyRewards";
import { LoyaltyError, loyaltyFailure, loyaltyJSON, merchantLoyaltyContext, requireLoyaltyWrite } from "@/lib/merchantLoyaltyServer";

export async function PATCH(request: Request) {
  try {
    requireLoyaltyWrite(request);
    const {client,memberId}=await merchantLoyaltyContext(request);
    const input=parseLoyaltyCampaign(await request.json().catch(()=>null));
    if(!input) throw new LoyaltyError("loyalty-invalid-campaign",400);
    const {data,error}=await client.rpc("set_owner_loyalty_campaign",{p_venue_member_id:memberId,
      p_stamp_goal:input.stampGoal,p_reward_description:input.rewardDescription,p_campaign_model:input.campaignModel});
    if(error) throw error;
    if(data?.ok!==true) throw new Error("invalid-result");
    return loyaltyJSON(data);
  } catch(error) { return loyaltyFailure(error); }
}
