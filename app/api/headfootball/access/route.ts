import { resolveDevice } from "@/lib/deviceCookie";
import { requireHeadFootball } from "@/lib/headFootballAccessServer";
import { gameModuleErrorResponse } from "@/lib/guestGameAccessServer";
import { sanitizeTenantId } from "@/lib/tenant";

export async function GET(request: Request) {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
  try {
    const tenant = sanitizeTenantId(new URL(request.url).searchParams.get("tenant"));
    if (!tenant) return json({ ok: false, reason: "invalid-tenant" }, 400);
    const device = await resolveDevice(request);
    if (device.fresh) return json({ ok: false, reason: "guest-session-required" }, 401);
    return json({ ok: true, ...await requireHeadFootball(device.id, tenant.toLowerCase()) });
  } catch (error) {
    return gameModuleErrorResponse(error) ?? json({ ok: false, reason: "game-access-unavailable" }, 503);
  }
}
