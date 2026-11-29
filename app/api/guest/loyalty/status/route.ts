import { resolveDevice } from "@/lib/deviceCookie";
import { resolvePlayerSession } from "@/lib/playerAccountServer";
import { readCustomerLoyaltyCard } from "@/lib/customerLoyaltyServer";
import { LoyaltyError, loyaltyFailure, loyaltyJSON } from "@/lib/merchantLoyaltyServer";
import { sanitizeTenantId } from "@/lib/tenant";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if ((origin && origin !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site") {
      throw new LoyaltyError("invalid-origin", 403);
    }
    const tenant = sanitizeTenantId(url.searchParams.get("tenant"))?.toLowerCase();
    if (!tenant || [...url.searchParams.keys()].some((key) => key !== "tenant") || url.searchParams.getAll("tenant").length !== 1) {
      throw new LoyaltyError("invalid-request", 400);
    }
    const device = await resolveDevice(request);
    if (device.fresh) throw new LoyaltyError("loyalty-auth-required", 401);
    const session = await resolvePlayerSession(request, device.id);
    const card = await readCustomerLoyaltyCard(device.id, session?.sessionId ?? null, tenant);
    return loyaltyJSON({ ok: true, card });
  } catch (error) {
    const response = loyaltyFailure(error);
    return response.status >= 500 ? loyaltyJSON({ ok: false, reason: "loyalty-read-unavailable" }, 503) : response;
  }
}
