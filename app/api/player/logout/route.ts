import { NextResponse } from "next/server";
import {
  applyDeviceCookie,
  createDeviceForId,
  createFreshDevice,
  resolveDevice,
} from "@/lib/deviceCookie";
import {
  clearPlayerOAuthStateCookie,
  clearPlayerSessionCookie,
  hasValidOrigin,
  logPlayerAccountError,
  logoutPlayerDevice,
  resolvePlayerSession,
} from "@/lib/playerAccountServer";

const NO_STORE = { "Cache-Control": "private, no-store" };

export async function POST(request: Request) {
  try {
    if (!hasValidOrigin(request)) {
      return NextResponse.json({ ok: false, reason: "invalid-origin" }, { status: 403 });
    }
    const device = await resolveDevice(request);
    const playerSession = await resolvePlayerSession(request, device.id);
    const requestedDevice = await createFreshDevice();
    const result = await logoutPlayerDevice({
      guestId: device.id,
      playerSessionId: playerSession?.sessionId ?? null,
      newGuestId: requestedDevice.id,
    });
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, reason: result.reason },
        { status: 400, headers: NO_STORE },
      );
    }

    const nextDevice =
      result.newGuestId === requestedDevice.id
        ? requestedDevice
        : await createDeviceForId(result.newGuestId);

    const response = NextResponse.json(
      {
        ok: true,
        tableSessionTransferred: result.tableSessionTransferred,
        idempotentReplay: result.idempotentReplay,
      },
      { headers: NO_STORE },
    );
    clearPlayerOAuthStateCookie(response);
    clearPlayerSessionCookie(response);
    return applyDeviceCookie(response, nextDevice.token, nextDevice.fresh);
  } catch (error) {
    logPlayerAccountError("logout", error);
    return NextResponse.json(
      { ok: false, reason: "logout-failed" },
      { status: 500, headers: NO_STORE },
    );
  }
}
