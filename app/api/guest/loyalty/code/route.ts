import { resolveDevice } from "@/lib/deviceCookie";
import { resolvePlayerSession } from "@/lib/playerAccountServer";
import { createLoyaltyCode, hashLoyaltyCode } from "@/lib/loyaltyCodeServer";
import { LoyaltyError, loyaltyFailure, loyaltyJSON, requireLoyaltyWrite } from "@/lib/merchantLoyaltyServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { sanitizeTenantId } from "@/lib/tenant";
export async function POST(request: Request) {
  try {
    requireLoyaltyWrite(request);
    const body = await request.json().catch(() => null);
    const tenant = sanitizeTenantId(body?.tenantId)?.toLowerCase();
    if (!tenant || !body || Object.keys(body).length !== 1) throw new LoyaltyError("invalid-venue", 400);
    const device = await resolveDevice(request);
    if (device.fresh) throw new LoyaltyError("loyalty-auth-required", 401);
    const playerSession = await resolvePlayerSession(request, device.id);
    for (let attempt = 0; attempt < 8; attempt++) {
    const code = createLoyaltyCode();
    const { data, error } = await getSupabaseAdmin().rpc("issue_loyalty_customer_code", {
      p_guest_id: device.id, p_venue_slug: tenant, p_code_hash: hashLoyaltyCode(code, tenant),
      p_player_session_id: playerSession?.sessionId ?? null,
    });
    if (error?.message === "loyalty-code-collision" || error?.code === "23505") continue;
    if (error) throw error;
    if (!data?.ok) throw new Error("invalid-result");
    return loyaltyJSON({ ok: true, code, expiresAt: data.expires_at });
    }
    throw new LoyaltyError("loyalty-code-throttled", 429);
  } catch (error) { return loyaltyFailure(error); }
}
