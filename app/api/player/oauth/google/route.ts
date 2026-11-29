import { NextResponse } from "next/server";
import {
  applyPlayerOAuthStateCookie,
  createPlayerOAuthClient,
  logPlayerAccountError,
  safePlayerReturnPath,
} from "@/lib/playerAccountServer";

const NO_STORE = { "Cache-Control": "private, no-store" };

function returnWithError(request: Request, returnTo: string): NextResponse {
  const target = new URL(returnTo, request.url);
  target.searchParams.set("playerAuth", "oauth_start_failed");
  return NextResponse.redirect(target, { headers: NO_STORE });
}

export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const returnTo = safePlayerReturnPath(requestUrl.searchParams.get("returnTo"));

  try {
    const callbackUrl = new URL("/api/player/oauth/callback", requestUrl.origin);
    const { client, snapshot } = createPlayerOAuthClient();
    const { data, error } = await client.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: callbackUrl.toString(),
        skipBrowserRedirect: true,
        queryParams: { prompt: "select_account" },
      },
    });
    if (error || !data.url) {
      if (error) logPlayerAccountError("google-oauth-start-provider", error);
      return returnWithError(request, returnTo);
    }

    const storage = snapshot();
    if (Object.keys(storage).length === 0) {
      throw new Error("missing-pkce-verifier");
    }
    return applyPlayerOAuthStateCookie(
      NextResponse.redirect(data.url, { headers: NO_STORE }),
      { returnTo, storage },
    );
  } catch (error) {
    logPlayerAccountError("google-oauth-start", error);
    return returnWithError(request, returnTo);
  }
}
