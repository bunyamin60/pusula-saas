import {
  defaultGuestAvatarUrl,
  isGuestAvatarUrl,
} from "@/lib/guestAvatars";

export type CustomerProfile = {
  name: string;
  /** Public path e.g. /images/avatar/avatar-man1.webp */
  avatarUrl?: string | null;
};

export type PlayerAccountState = {
  id: string;
  displayName: string | null;
  avatarKey: string | null;
  verified: boolean;
  verifiedAt: string | null;
  canEdit: boolean;
};

const STORAGE_KEY = "customer_profile";

export function readCustomerProfile(): CustomerProfile | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CustomerProfile>;
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    if (!name) return null;
    const avatarUrl =
      typeof parsed.avatarUrl === "string" && isGuestAvatarUrl(parsed.avatarUrl)
        ? parsed.avatarUrl
        : null;
    return { name, avatarUrl };
  } catch {
    return null;
  }
}

export function writeCustomerProfile(profile: CustomerProfile): CustomerProfile {
  const avatarUrl =
    typeof profile.avatarUrl === "string" && isGuestAvatarUrl(profile.avatarUrl)
      ? profile.avatarUrl
      : defaultGuestAvatarUrl();
  const next: CustomerProfile = {
    name: profile.name.trim().slice(0, 15),
    avatarUrl,
  };
  if (typeof window !== "undefined" && next.name) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event("customer-profile-changed"));
  }
  return next;
}

export function clearCustomerProfile(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(STORAGE_KEY);
  window.dispatchEvent(new Event("customer-profile-changed"));
}

type PlayerAccountApiPayload = {
  ok?: boolean;
  canEdit?: boolean;
  account?: {
    id?: unknown;
    display_name?: unknown;
    avatar_key?: unknown;
    verified?: unknown;
    verified_at?: unknown;
  };
};

function parsePlayerAccount(payload: PlayerAccountApiPayload): PlayerAccountState | null {
  const account = payload.account;
  if (payload.ok !== true || typeof account?.id !== "string") return null;
  const displayName =
    typeof account.display_name === "string" && account.display_name.trim()
      ? account.display_name.trim()
      : null;
  const avatarKey = isGuestAvatarUrl(
    typeof account.avatar_key === "string" ? account.avatar_key : null,
  )
    ? account.avatar_key as string
    : null;
  return {
    id: account.id,
    displayName,
    avatarKey,
    verified: account.verified === true,
    verifiedAt:
      typeof account.verified_at === "string" ? account.verified_at : null,
    canEdit: payload.canEdit === true,
  };
}

export async function loadPlayerAccount(): Promise<PlayerAccountState | null> {
  const response = await fetch("/api/player/account", {
    method: "GET",
    cache: "no-store",
  });
  if (!response.ok) return null;
  const account = parsePlayerAccount(
    (await response.json()) as PlayerAccountApiPayload,
  );
  if (!account) return null;
  if (account.displayName) {
    writeCustomerProfile({
      name: account.displayName,
      avatarUrl: account.avatarKey,
    });
  } else {
    clearCustomerProfile();
  }
  return account;
}

export async function savePlayerProfile(
  profile: CustomerProfile,
): Promise<{ ok: true; profile: CustomerProfile } | { ok: false; reason: string }> {
  const name = profile.name.trim().slice(0, 32);
  const avatarKey = isGuestAvatarUrl(profile.avatarUrl)
    ? profile.avatarUrl
    : defaultGuestAvatarUrl();
  const response = await fetch("/api/player/account", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName: name, avatarKey }),
  });
  const payload = (await response.json().catch(() => null)) as {
    ok?: boolean;
    reason?: string;
  } | null;
  if (!response.ok || payload?.ok !== true) {
    return { ok: false, reason: payload?.reason ?? "profile-update-failed" };
  }
  return { ok: true, profile: writeCustomerProfile({ name, avatarUrl: avatarKey }) };
}

export async function logoutPlayerAccount(): Promise<
  { ok: true } | { ok: false; reason: string }
> {
  const response = await fetch("/api/player/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
  });
  const payload = (await response.json().catch(() => null)) as {
    ok?: boolean;
    reason?: string;
  } | null;
  if (!response.ok || payload?.ok !== true) {
    return { ok: false, reason: payload?.reason ?? "logout-failed" };
  }
  clearCustomerProfile();
  return { ok: true };
}
