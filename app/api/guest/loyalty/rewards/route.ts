import { resolveDevice } from "@/lib/deviceCookie";
import { resolvePlayerSession } from "@/lib/playerAccountServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { parseLoyaltyRewards } from "@/lib/loyaltyRewards";
import { LoyaltyError, loyaltyFailure, loyaltyJSON } from "@/lib/merchantLoyaltyServer";
import { sanitizeTenantId } from "@/lib/tenant";

export async function GET(request: Request) {
  try {
    const url=new URL(request.url),origin=request.headers.get("origin");
    if((origin&&origin!==url.origin)||request.headers.get("sec-fetch-site")==="cross-site") throw new LoyaltyError("invalid-origin",403);
    const tenant=sanitizeTenantId(url.searchParams.get("tenant"))?.toLowerCase();
    if(!tenant||[...url.searchParams.keys()].some(k=>k!=="tenant")||url.searchParams.getAll("tenant").length!==1) throw new LoyaltyError("invalid-request",400);
    const guest=await resolveDevice(request);
    if(guest.fresh) throw new LoyaltyError("loyalty-auth-required",401);
    const session=await resolvePlayerSession(request,guest.id);
    const {data,error}=await getSupabaseAdmin().rpc("read_guest_loyalty_rewards",{p_guest_id:guest.id,p_player_session_id:session?.sessionId??null});
    if(error) throw error;
    const rewards=data?.ok===true?parseLoyaltyRewards(data):null;
    if(!rewards) throw new LoyaltyError("loyalty-read-unavailable",503);
    if(rewards.venueSlug!==tenant) throw new LoyaltyError("venue-mismatch",403);
    return loyaltyJSON({ok:true,...rewards});
  } catch(error) {
    const response=loyaltyFailure(error);
    return response.status>=500?loyaltyJSON({ok:false,reason:"loyalty-read-unavailable"},503):response;
  }
}
