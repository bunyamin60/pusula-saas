"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import {
  loadPlayerAccount,
  logoutPlayerAccount,
  type PlayerAccountState,
} from "@/lib/customerProfile";

type AuthStatus =
  | "linked"
  | "recovered"
  | "success"
  | "cancelled"
  | "failed"
  | "oauth_start_failed";

function readAuthStatus(): AuthStatus | null {
  const value = new URLSearchParams(window.location.search).get("playerAuth");
  return value === "linked" ||
    value === "recovered" ||
    value === "success" ||
    value === "cancelled" ||
    value === "failed" ||
    value === "oauth_start_failed"
    ? value
    : null;
}

export function PlayerAccountSecurity({
  onRecovered,
  onLoggedOut,
}: {
  onRecovered: (account: PlayerAccountState) => void;
  onLoggedOut: () => void;
}) {
  const pathname = usePathname();
  const [account, setAccount] = useState<PlayerAccountState | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const onRecoveredRef = useRef(onRecovered);

  useEffect(() => {
    onRecoveredRef.current = onRecovered;
  }, [onRecovered]);

  useEffect(() => {
    let cancelled = false;
    const status = readAuthStatus();
    queueMicrotask(() => {
      if (!cancelled) setAuthStatus(status);
    });
    if (status) {
      const current = new URL(window.location.href);
      current.searchParams.delete("playerAuth");
      window.history.replaceState(null, "", `${current.pathname}${current.search}${current.hash}`);
    }

    void loadPlayerAccount().then((next) => {
      if (cancelled || !next) return;
      setAccount(next);
      if (status === "linked" || status === "recovered" || status === "success") {
        onRecoveredRef.current(next);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const googleAuthHref = `/api/player/oauth/google?returnTo=${encodeURIComponent(pathname)}`;

  async function logout() {
    if (logoutBusy) return;
    setLogoutBusy(true);
    setLogoutError(null);
    const result = await logoutPlayerAccount();
    if (!result.ok) {
      setLogoutBusy(false);
      setLogoutError("Bu cihazda çıkış yapılamadı. Lütfen tekrar dene.");
      return;
    }
    setAccount(null);
    onLoggedOut();
    window.location.reload();
  }

  if (account?.verified) {
    return (
      <article className="rounded-3xl border border-[var(--card-border)] bg-[var(--card-surface)] p-5 shadow-sm">
        <p className="font-sans text-sm font-extrabold text-[var(--text-headline)]">
          Hesabın güvende
        </p>
        <p className="mt-1.5 font-sans text-sm font-medium leading-relaxed text-[var(--text-body)]">
          Profilin, XP&apos;n ve skorların Google hesabınla farklı cihazlarda geri alınabilir.
        </p>
        {authStatus === "linked" || authStatus === "success" ? (
          <p role="status" className="mt-3 text-sm font-bold text-emerald-700">
            Hesabın başarıyla bağlandı.
          </p>
        ) : null}
        {authStatus === "recovered" ? (
          <p role="status" className="mt-3 text-sm font-bold text-emerald-700">
            Hesabın geri yüklendi.
          </p>
        ) : null}
        <p className="mt-4 font-sans text-xs font-medium leading-relaxed text-[var(--text-body)]">
          Hesabın ve kazanımların silinmez. Bu cihazda Misafir olarak devam edersin.
        </p>
        {logoutError ? (
          <p role="alert" className="mt-3 text-sm font-bold text-red-600">
            {logoutError}
          </p>
        ) : null}
        <button
          type="button"
          onClick={() => void logout()}
          disabled={logoutBusy}
          className="mt-3 min-h-12 w-full rounded-2xl border border-[var(--border)] px-4 py-3 font-sans text-sm font-bold text-[var(--text-headline)] transition active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {logoutBusy ? "Çıkış yapılıyor..." : "Bu cihazda çıkış yap"}
        </button>
      </article>
    );
  }

  const errorMessage =
    authStatus === "cancelled"
      ? "Google ile devam etme işlemi iptal edildi."
      : authStatus === "failed" || authStatus === "oauth_start_failed"
        ? "Google hesabı bağlanamadı. Lütfen tekrar dene."
        : null;

  return (
    <article className="rounded-3xl border border-[var(--card-border)] bg-[var(--card-surface)] p-5 shadow-sm">
      <h2 className="font-sans text-base font-extrabold text-[var(--text-headline)]">
        {account?.verified ? "Google ile yeniden giriş yap" : "Hesabını güvenceye al"}
      </h2>
      <p className="mt-1.5 font-sans text-sm font-medium leading-relaxed text-[var(--text-body)]">
        Skorların, XP&apos;n ve profilin cihaz değiştirsen bile Google hesabınla korunsun.
      </p>
      {errorMessage ? (
        <p role="alert" className="mt-3 text-sm font-bold text-red-600">
          {errorMessage}
        </p>
      ) : null}
      <div className="mt-4 space-y-2">
        <a
          href={googleAuthHref}
          className="btn-primary w-full disabled:opacity-50"
        >
          Google ile devam et
        </a>
        <a
          href={googleAuthHref}
          className="flex min-h-12 w-full items-center justify-center rounded-2xl border border-[var(--border)] px-4 py-3 text-center font-sans text-sm font-bold text-[var(--text-headline)]"
        >
          Daha önce hesabın var mı? Google ile devam et
        </a>
      </div>
    </article>
  );
}
