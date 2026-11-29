import { NextResponse } from "next/server";
import { applyDeviceCookie, resolveDevice } from "@/lib/deviceCookie";
import {
  applyPlayerSessionCookie,
  clearPlayerOAuthStateCookie,
  createPlayerOAuthClient,
  createPlayerSession,
  getPlayerAccount,
  isVerifiedGoogleUser,
  logPlayerAccountError,
  readPlayerOAuthState,
  safePlayerReturnPath,
} from "@/lib/playerAccountServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";

const NO_STORE = { "Cache-Control": "private, no-store" };

function redirectToPlayerPage(
  request: Request,
  returnTo: string,
  status: "linked" | "recovered" | "cancelled" | "failed",
): NextResponse {
  const target = new URL(safePlayerReturnPath(returnTo), request.url);
  target.searchParams.set("playerAuth", status);
  return clearPlayerOAuthStateCookie(
    NextResponse.redirect(target, { headers: NO_STORE }),
  );
}

export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const oauthState = readPlayerOAuthState(request);
  const returnTo = oauthState?.returnTo ?? "/";
  const providerError = requestUrl.searchParams.get("error");
  const code = requestUrl.searchParams.get("code");

  if (providerError) {
    return redirectToPlayerPage(request, returnTo, "cancelled");
  }
  if (!oauthState || !code) {
    return redirectToPlayerPage(request, returnTo, "failed");
  }

  const device = await resolveDevice(request);
  try {
    const { client } = createPlayerOAuthClient(oauthState.storage);
    const { data: exchanged, error: exchangeError } =
      await client.auth.exchangeCodeForSession(code);
    if (exchangeError || !exchanged.session?.access_token) {
      if (exchangeError) {
        logPlayerAccountError("google-oauth-exchange-provider", exchangeError);
      }
      return redirectToPlayerPage(request, returnTo, "failed");
    }

    const { data: userData, error: userError } = await client.auth.getUser(
      exchanged.session.access_token,
    );
    if (userError || !isVerifiedGoogleUser(userData.user)) {
      if (userError) logPlayerAccountError("google-oauth-user-provider", userError);
      return redirectToPlayerPage(request, returnTo, "failed");
    }

    const sourceAccount = await getPlayerAccount(device.id);

    const { data, error } = await getSupabaseAdmin().rpc("claim_player_account", {
      p_guest_id: device.id,
      p_auth_user_id: userData.user.id,
    });
    if (error) throw error;
    const account = data as {
      ok?: boolean;
      id?: string;
      reason?: string;
      claim_type?: "first_claim" | "existing" | "recovery";
    };
    if (account?.ok !== true || !account.id) {
      logPlayerAccountError(
        "google-oauth-claim",
        new Error(account?.reason ?? "account-claim-failed"),
      );
      return redirectToPlayerPage(request, returnTo, "failed");
    }

    const playerToken = await createPlayerSession(account.id);
    const response = redirectToPlayerPage(
      request,
      returnTo,
      account.claim_type === "recovery" || account.id !== sourceAccount.id
        ? "recovered"
        : "linked",
    );
    applyDeviceCookie(response, device.token, device.fresh);
    return applyPlayerSessionCookie(response, playerToken);
  } catch (error) {
    logPlayerAccountError("google-oauth-callback", error);
    return redirectToPlayerPage(request, returnTo, "failed");
  }
}
