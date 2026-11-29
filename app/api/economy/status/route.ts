import { NextResponse } from "next/server";
import { applyDeviceCookie, resolveDevice } from "@/lib/deviceCookie";
import { economyClient } from "@/lib/economyServer";
import { gameModuleErrorResponse, requireGuestGames } from "@/lib/guestGameAccessServer";

async function status(request: Request) {
  const device = await resolveDevice(request);
  // Legacy status is not a verified-recipient reward settlement entry point.
  // Keep this request free of the old weekly stamp award side effect.
  const { venueSlug: tenantId } = await requireGuestGames(device.id);
  const { data, error } = await economyClient().rpc("get_economy_status", {
    p_tenant_id: tenantId,
    p_client_id: device.id,
  });
  if (error) {
    return applyDeviceCookie(
      NextResponse.json({ ok: false, reason: error.message }, { status: 500 }),
      device.token,
      device.fresh,
    );
  }
  return applyDeviceCookie(
    NextResponse.json(data),
    device.token,
    device.fresh,
  );
}

export async function GET(request: Request) {
  try {
    return await status(request);
  } catch (error) {
    const denied = gameModuleErrorResponse(error);
    if (denied) return denied;
    return NextResponse.json(
      { ok: false, reason: error instanceof Error ? error.message : "failed" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    await request.json();
    return await status(request);
  } catch (error) {
    const denied = gameModuleErrorResponse(error);
    if (denied) return denied;
    return NextResponse.json(
      { ok: false, reason: error instanceof Error ? error.message : "failed" },
      { status: 500 },
    );
  }
}
