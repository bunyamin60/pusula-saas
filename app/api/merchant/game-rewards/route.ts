import { parseGameReward } from "@/lib/gameRewards";
import { requireWeeklyWrite, weeklyFailure, weeklyJSON, weeklyOwnerContext, WeeklyError } from "@/lib/weeklyPrizesServer";

async function respond(request: Request, write: boolean) {
  try {
    if (write) requireWeeklyWrite(request);
    const { client, memberId } = await weeklyOwnerContext(request);
    const settings = write ? parseGameReward(await request.json().catch(() => null)) : null;
    if (write && !settings) throw new WeeklyError("weekly-invalid-request", 400);
    const { data, error } = settings
      ? await client.rpc("save_owner_game_reward", {
          p_member: memberId, p_scope: settings.scope, p_enabled: settings.enabled,
          p_kind: settings.prizeKind, p_discount: settings.discountPercent, p_description: settings.description,
          p_target_minutes: settings.targetMinutes, p_valid_days: settings.validDays,
          p_total_quota: settings.totalQuota, p_per_player_limit: settings.perPlayerLimit,
        })
      : await client.rpc("read_owner_game_rewards", { p_member: memberId });
    if (error) throw error;
    if (!data?.ok) throw new WeeklyError("weekly-unavailable", 503);
    return weeklyJSON(data);
  } catch (error) {
    return weeklyFailure(error);
  }
}

export const GET = (request: Request) => respond(request, false);
export const POST = (request: Request) => respond(request, true);
