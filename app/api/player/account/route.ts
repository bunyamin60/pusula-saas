import { NextResponse } from "next/server";
import { applyDeviceCookie, resolveDevice } from "@/lib/deviceCookie";
import { isGuestAvatarUrl } from "@/lib/guestAvatars";
import {
  getPlayerAccount,
  hasValidOrigin,
  logPlayerAccountError,
  resolvePlayerSession,
} from "@/lib/playerAccountServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";

const NO_STORE = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const device = await resolveDevice(request);
  try {
    const account = await getPlayerAccount(device.id);
    const session = await resolvePlayerSession(request, device.id);
    return applyDeviceCookie(
      NextResponse.json(
        { ok: true, account, canEdit: !account.verified || session != null },
        { headers: NO_STORE },
      ),
      device.token,
      device.fresh,
    );
  } catch (error) {
    logPlayerAccountError("read", error);
    return applyDeviceCookie(
      NextResponse.json(
        { ok: false, reason: "player-account-failed" },
        { status: 500, headers: NO_STORE },
      ),
      device.token,
      device.fresh,
    );
  }
}

export async function PATCH(request: Request) {
  const device = await resolveDevice(request);
  try {
    if (!hasValidOrigin(request)) {
      return NextResponse.json(
        { ok: false, reason: "invalid-origin" },
        { status: 403, headers: NO_STORE },
      );
    }
    const body = (await request.json()) as {
      displayName?: unknown;
      avatarKey?: unknown;
    };
    const displayName =
      typeof body.displayName === "string" ? body.displayName.trim() : "";
    const avatarKey =
      typeof body.avatarKey === "string" && isGuestAvatarUrl(body.avatarKey)
        ? body.avatarKey
        : null;
    if (!displayName || displayName.length > 32 || !avatarKey) {
      return NextResponse.json(
        { ok: false, reason: "invalid-profile" },
        { status: 400, headers: NO_STORE },
      );
    }

    const playerSession = await resolvePlayerSession(request, device.id);
    const { data, error } = await getSupabaseAdmin().rpc("update_player_profile", {
      p_guest_id: device.id,
      p_auth_user_id: playerSession?.authUserId ?? null,
      p_display_name: displayName,
      p_avatar_key: avatarKey,
    });
    if (error) throw error;
    const result = data as { ok?: boolean; reason?: string };
    if (result?.ok !== true) {
      const authRequired = result?.reason === "player_auth_required";
      return NextResponse.json(
        { ok: false, reason: result?.reason ?? "profile-update-failed" },
        { status: authRequired ? 401 : 400, headers: NO_STORE },
      );
    }
    return applyDeviceCookie(
      NextResponse.json({ ok: true, account: result }, { headers: NO_STORE }),
      device.token,
      device.fresh,
    );
  } catch (error) {
    logPlayerAccountError("profile", error);
    return NextResponse.json(
      { ok: false, reason: "profile-update-failed" },
      { status: 500, headers: NO_STORE },
    );
  }
}
