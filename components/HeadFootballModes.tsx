"use client";
import Link from "next/link";
import { useState } from "react";
import { HeadFootballOnline } from "@/components/HeadFootballOnline";
import { HeadFootballBot } from "@/components/HeadFootballBot";
import styles from "./HeadFootballGame.module.css";

// Mounted only after the existing signed guest/table + server games/owner gate.
export function HeadFootballModes({ tenantId }: { tenantId: string }) {
  const [mode, setMode] = useState<"online" | "bot" | null>(null);
  if (mode === "online") return <HeadFootballOnline tenantId={tenantId} />;
  if (mode === "bot") return <HeadFootballBot onExit={() => setMode(null)} />;
  return <main className={`${styles.access} ${styles.lobby}`}>
    <header className={styles.lobbyHeader}><Link href={`/${tenantId}`}>← Oyunlar</Link><span className={styles.eyebrow}>KAFE DERBİSİ</span></header>
    <section className={styles.lobbyCard}>
      <span className={styles.eyebrow}>TEK SAHA. İKİ SEÇENEK.</span><h1>Kafa Topu</h1>
      <p>Aynı kafeden bir rakiple eşleş veya botla antrenman yap.</p>
      <button className={styles.primary} onClick={() => setMode("online")}>Online Oyna</button>
      <button className={styles.primary} onClick={() => setMode("bot")}>Bota Karşı Oyna</button>
      <small>60 saniye · Eğlence maçı · XP / ödül yok</small>
    </section>
  </main>;
}
