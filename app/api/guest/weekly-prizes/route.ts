import { randomBytes } from "node:crypto";
import { resolveDevice } from "@/lib/deviceCookie";
import { resolvePlayerSession } from "@/lib/playerAccountServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { isUuid } from "@/lib/guestSessionServer";
import { WeeklyError, hashWeeklyCode, requireWeeklyWrite, weeklyFailure, weeklyJSON } from "@/lib/weeklyPrizesServer";

async function context(request: Request) {
  const device = await resolveDevice(request);
  if (device.fresh) throw new WeeklyError("weekly-session-required",401);
  const session = await resolvePlayerSession(request,device.id);
  return {p_guest:device.id,p_player_session:session?.sessionId??null};
}
export async function GET(request: Request) {
  try {
    const {data,error} = await getSupabaseAdmin().rpc("read_guest_weekly_prizes",await context(request));
    if (error) throw error;
    if (!data?.ok) throw new WeeklyError("weekly-unavailable",503);
    return weeklyJSON(data);
  } catch(error) { return weeklyFailure(error); }
}
export async function POST(request: Request) {
  try {
    requireWeeklyWrite(request);
    const b = await request.json().catch(()=>null);
    if (!b || Object.keys(b).length!==1 || !isUuid(b.prizeId)) throw new WeeklyError("weekly-invalid-request",400);
    const ctx = await context(request);
    const code = randomBytes(16).toString("hex");
    const {data,error} = await getSupabaseAdmin().rpc("issue_weekly_prize_code",{...ctx,p_prize:b.prizeId,p_hash:hashWeeklyCode(code)});
    if (error) throw error;
    if (!data?.ok) throw new WeeklyError("weekly-unavailable",503);
    return weeklyJSON({...data,code});
  } catch(error) { return weeklyFailure(error); }
}
