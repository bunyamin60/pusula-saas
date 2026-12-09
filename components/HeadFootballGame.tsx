"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { syncGuestTableSession } from "@/lib/tableSession";
import styles from "./HeadFootballGame.module.css";
import { HeadFootballOnline } from "@/components/HeadFootballOnline";

// Intentionally outside GuestProviders/GameContainer: those start economic
// timers. The online duel has no XP, score submission or reward lifecycle.
export function HeadFootballEntry({ tenantId }: { tenantId: string }) {
  const [access, setAccess] = useState<"loading" | "allowed" | "denied">("loading");
  const [reason, setReason] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    async function check() {
      try {
        // Reuses the signed cookie and existing fresh-table/QR mechanism;
        // online room membership separately requires real venue verification.
        const session = await syncGuestTableSession({ tenantId, action: "touch" });
        if (!session?.table) throw Error("active_session_required");
        const r = await fetch(`/api/headfootball/access?tenant=${encodeURIComponent(tenantId)}`, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        const data = await r.json();
        if (!r.ok || data.ok !== true || data.venueSlug !== tenantId || data.rewardsEnabled !== false) throw Error(data.reason || "game-access-unavailable");
        if (alive) { setAccess("allowed"); timer = setTimeout(check, 40_000); }
      } catch (error) {
        if (!alive) return;
        setAccess("denied"); setReason(error instanceof Error ? error.message : "game-access-unavailable");
      }
    }
    void check();
    return () => { alive = false; clearTimeout(timer); controller.abort(); };
  }, [tenantId, attempt]);
  if (access === "allowed") return <HeadFootballOnline tenantId={tenantId} />;
  const messages: Record<string, string> = {
    active_session_required: "Oynamak için önce bu kafenin masa QR’ını okut.",
    "module-disabled": "Bu kafede oyun paketi etkin değil.",
    "game-disabled": "Kafa Topu bu kafede kapalı.",
    "venue-mismatch": "Masa oturumun farklı bir kafeye ait. Bu kafenin QR’ını okut.",
  };
  return <main className={styles.access}>
    <span className={styles.eyebrow}>KAFE DERBİSİ</span><h1>Kafa Topu</h1>
    <p role="status">{access === "loading" ? "Saha hazırlanıyor…" : messages[reason] ?? "Oyun erişimi doğrulanamadı. Lütfen tekrar dene."}</p>
    {access === "denied" && <button onClick={() => { setAccess("loading"); setAttempt(n => n + 1); }}>Tekrar dene</button>}
    <Link href={`/${tenantId}`}>Kafeye dön</Link>
  </main>;
}
