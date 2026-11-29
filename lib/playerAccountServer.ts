import "server-only";

import { createClient, type User } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { getSupabasePublicEnv } from "@/lib/supabase/env";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";

export const PLAYER_SESSION_COOKIE = "arada_player_session";
export const PLAYER_OAUTH_COOKIE = "arada_player_oauth";
const PLAYER_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const PLAYER_OAUTH_MAX_AGE_SECONDS = 10 * 60;
const PLAYER_OAUTH_STORAGE_KEY = "arada-player-oauth";

export type PlayerAccountPayload = {
  id: string;
  display_name: string | null;
  avatar_key: string | null;
  verified: boolean;
  verified_at: string | null;
};

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

type PlayerOAuthState = {
  returnTo: string;
  storage: Record<string, string>;
};

function base64UrlToText(value: string): string {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(
    Math.ceil(value.length / 4) * 4,
    "=",
  );
  const binary = atob(padded);
  return new TextDecoder().decode(
    Uint8Array.from(binary, (character) => character.charCodeAt(0)),
  );
}

function textToBase64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value));
}

export function safePlayerReturnPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\")
  ) {
    return "/";
  }
  return value;
}

export function createPlayerOAuthClient(
  initialStorage: Record<string, string> = {},
) {
  const values = new Map(Object.entries(initialStorage));
  const storage = {
    async getItem(key: string) {
      return values.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      values.set(key, value);
    },
    async removeItem(key: string) {
      values.delete(key);
    },
  };
  const { url, key } = getSupabasePublicEnv();
  const client = createClient(url, key, {
    auth: {
      storage,
      storageKey: PLAYER_OAUTH_STORAGE_KEY,
      flowType: "pkce",
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  return {
    client,
    snapshot: () => Object.fromEntries(values),
  };
}

export function isVerifiedGoogleUser(user: User | null): user is User {
  if (!user?.id || !user.email_confirmed_at) return false;
  const providers = Array.isArray(user.app_metadata?.providers)
    ? user.app_metadata.providers
    : [];
  return (
    user.app_metadata?.provider === "google" ||
    providers.includes("google") ||
    user.identities?.some((identity) => identity.provider === "google") === true
  );
}

export function hasValidOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}

export async function getPlayerAccount(
  guestId: string,
): Promise<PlayerAccountPayload> {
  const { data, error } = await getSupabaseAdmin().rpc("get_player_account", {
    p_guest_id: guestId,
  });
  if (error) throw error;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("invalid-player-account-response");
  }
  return data as PlayerAccountPayload;
}

export async function resolvePlayerSession(
  request: Request,
  guestId?: string,
): Promise<{ sessionId: string; accountId: string; authUserId: string } | null> {
  const rawCookie = request.headers.get("cookie") ?? "";
  const encodedName = `${PLAYER_SESSION_COOKIE}=`;
  const token = rawCookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(encodedName))
    ?.slice(encodedName.length);
  if (!token) return null;

  const tokenHash = await sha256(decodeURIComponent(token));
  const admin = getSupabaseAdmin();
  const { data: session, error } = await admin
    .from("player_auth_sessions")
    .select("id, player_account_id, expires_at, revoked_at")
    .eq("token_hash", tokenHash)
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) throw error;
  if (!session) return null;

  if (guestId) {
    const { data: mapping, error: mappingError } = await admin
      .from("player_account_guests")
      .select("player_account_id")
      .eq("guest_id", guestId)
      .maybeSingle();
    if (mappingError) throw mappingError;
    if (mapping?.player_account_id !== session.player_account_id) return null;
  }

  const { data: account, error: accountError } = await admin
    .from("player_accounts")
    .select("auth_user_id")
    .eq("id", session.player_account_id)
    .maybeSingle();
  if (accountError) throw accountError;
  if (!account?.auth_user_id) return null;

  void admin
    .from("player_auth_sessions")
    .update({ last_seen_at: new Date().toISOString() })
    .eq("id", session.id);

  return {
    sessionId: session.id,
    accountId: session.player_account_id,
    authUserId: account.auth_user_id,
  };
}

export async function createPlayerSession(accountId: string): Promise<string> {
  const random = crypto.getRandomValues(new Uint8Array(32));
  const token = bytesToBase64Url(random);
  const tokenHash = await sha256(token);
  const expiresAt = new Date(
    Date.now() + PLAYER_SESSION_MAX_AGE_SECONDS * 1000,
  ).toISOString();
  const { error } = await getSupabaseAdmin().from("player_auth_sessions").insert({
    player_account_id: accountId,
    token_hash: tokenHash,
    expires_at: expiresAt,
  });
  if (error) throw error;
  return token;
}

export function applyPlayerSessionCookie(
  response: NextResponse,
  token: string,
): NextResponse {
  response.cookies.set(PLAYER_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: PLAYER_SESSION_MAX_AGE_SECONDS,
  });
  return response;
}

export function readPlayerOAuthState(request: Request): PlayerOAuthState | null {
  const rawCookie = request.headers.get("cookie") ?? "";
  const encodedName = `${PLAYER_OAUTH_COOKIE}=`;
  const encoded = rawCookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(encodedName))
    ?.slice(encodedName.length);
  if (!encoded || encoded.length > 3800) return null;

  try {
    const parsed = JSON.parse(base64UrlToText(decodeURIComponent(encoded))) as {
      returnTo?: unknown;
      storage?: unknown;
    };
    if (!parsed.storage || typeof parsed.storage !== "object") return null;
    const entries = Object.entries(parsed.storage);
    if (
      entries.length === 0 ||
      entries.length > 8 ||
      entries.some(
        ([key, value]) =>
          key.length > 160 || typeof value !== "string" || value.length > 1024,
      )
    ) {
      return null;
    }
    return {
      returnTo: safePlayerReturnPath(parsed.returnTo),
      storage: Object.fromEntries(entries) as Record<string, string>,
    };
  } catch {
    return null;
  }
}

export function applyPlayerOAuthStateCookie(
  response: NextResponse,
  state: PlayerOAuthState,
): NextResponse {
  response.cookies.set(PLAYER_OAUTH_COOKIE, textToBase64Url(JSON.stringify(state)), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/player/oauth",
    maxAge: PLAYER_OAUTH_MAX_AGE_SECONDS,
  });
  return response;
}

export function clearPlayerOAuthStateCookie(
  response: NextResponse,
): NextResponse {
  response.cookies.set(PLAYER_OAUTH_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/player/oauth",
    maxAge: 0,
  });
  return response;
}

export function clearPlayerSessionCookie(response: NextResponse): NextResponse {
  response.cookies.set(PLAYER_SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
  return response;
}

export async function revokePlayerSession(request: Request): Promise<void> {
  const session = await resolvePlayerSession(request);
  if (!session) return;
  const { error } = await getSupabaseAdmin()
    .from("player_auth_sessions")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", session.sessionId);
  if (error) throw error;
}

export async function logoutPlayerDevice(input: {
  guestId: string;
  playerSessionId: string | null;
  newGuestId: string;
}): Promise<
  | {
      ok: true;
      newGuestId: string;
      tableSessionTransferred: boolean;
      idempotentReplay: boolean;
    }
  | { ok: false; reason: string }
> {
  const { data, error } = await getSupabaseAdmin().rpc("logout_player_device", {
    p_guest_id: input.guestId,
    p_player_session_id: input.playerSessionId,
    p_new_guest_id: input.newGuestId,
  });
  if (error) throw error;
  const result = data as {
    ok?: boolean;
    reason?: string;
    new_guest_id?: string;
    table_session_transferred?: boolean;
    idempotent_replay?: boolean;
  } | null;
  if (result?.ok !== true || !result.new_guest_id) {
    return { ok: false, reason: result?.reason ?? "logout_failed" };
  }
  return {
    ok: true,
    newGuestId: result.new_guest_id,
    tableSessionTransferred: result.table_session_transferred === true,
    idempotentReplay: result.idempotent_replay === true,
  };
}

export function logPlayerAccountError(scope: string, error: unknown): void {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  console.error(`[player-account:${scope}] request failed`, {
    code: typeof candidate?.code === "string" ? candidate.code : "unknown",
    message:
      typeof candidate?.message === "string"
        ? candidate.message.slice(0, 300)
        : "Unexpected player account error",
  });
}
