import { NextResponse } from "next/server";
import { resolveDevice } from "@/lib/deviceCookie";
import { getCustomerVenueModules } from "@/lib/customerVenueModulesServer";
import { gameModuleErrorResponse } from "@/lib/guestGameAccessServer";
import { sanitizeTenantId } from "@/lib/tenant";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  try {
    const tenant = sanitizeTenantId(new URL(request.url).searchParams.get("tenant") ?? "");
    if (!tenant) return NextResponse.json({ ok: false, reason: "invalid-tenant" }, { status: 400, headers });
    const device = await resolveDevice(request);
    if (device.fresh) return NextResponse.json({ ok: false, reason: "guest-session-required" }, { status: 401, headers });
    const result = await getCustomerVenueModules(device.id, tenant.toLowerCase());
    return NextResponse.json({ ok: true, ...result }, { headers });
  } catch (error) {
    return gameModuleErrorResponse(error) ?? NextResponse.json(
      { ok: false, reason: "customer-modules-unavailable" }, { status: 503, headers },
    );
  }
}
