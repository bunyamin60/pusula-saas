import { parseWeeklyAction } from "@/lib/weeklyPrizes";
import { WeeklyError, hashWeeklyCode, requireWeeklyWrite, weeklyFailure, weeklyJSON, weeklyOwnerContext } from "@/lib/weeklyPrizesServer";

export async function GET(request: Request) {
  try {
    const {client,memberId} = await weeklyOwnerContext(request);
    const {data,error} = await client.rpc("read_owner_weekly_prizes",{p_member:memberId});
    if (error) throw error;
    if (!data?.ok) throw new WeeklyError("weekly-unavailable",503);
    return weeklyJSON(data);
  } catch (error) { return weeklyFailure(error); }
}
export async function POST(request: Request) {
  try {
    requireWeeklyWrite(request);
    const body = parseWeeklyAction(await request.json().catch(()=>null));
    if (!body) throw new WeeklyError("weekly-invalid-request",400);
    const {client,memberId} = await weeklyOwnerContext(request);
    const {data,error} = body.action === "settings"
      ? await client.rpc("save_owner_weekly_prizes",{p_member:memberId,p_enabled:body.enabled,p_kind:body.prizeKind,p_discount:body.discountPercent,p_description:body.description})
      : body.action === "preview"
        ? await client.rpc("preview_weekly_prize_code",{p_member:memberId,p_hash:hashWeeklyCode(body.code)})
        : await client.rpc("redeem_weekly_prize_code",{p_member:memberId,p_hash:hashWeeklyCode(body.code),p_key:body.idempotencyKey});
    if (error) throw error;
    if (!data?.ok) throw new WeeklyError("weekly-unavailable",503);
    return weeklyJSON(data);
  } catch (error) { return weeklyFailure(error); }
}
