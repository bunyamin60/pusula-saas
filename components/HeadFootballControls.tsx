"use client";
import { ArrowLeft, ArrowRight, ArrowUp, Zap } from "lucide-react";
import type { useFootballControls } from "@/lib/useFootballControls";
import styles from "./HeadFootballGame.module.css";

export function HeadFootballControls({ controls, name, coral = false, disabled = false }: {
  controls: ReturnType<typeof useFootballControls>; name: string; coral?: boolean; disabled?: boolean;
}) {
  return <div className={`${styles.controls} ${coral ? styles.coralControls : styles.mintControls}`} role="group" aria-label={`${name} · Kontroller`}>
    {([["left", "right"], ["jump", "kick"]] as const).map((group, i) => <div className={styles.controlGroup} key={i} role="group" aria-label={i === 0 ? "Hareket" : "Aksiyon"}>
      {group.map(action => {
        const Icon = { left: ArrowLeft, right: ArrowRight, jump: ArrowUp, kick: Zap }[action];
        const label = { left: "Sola", right: "Sağa", jump: "Zıpla", kick: "Şut" }[action];
        return <button key={action} type="button" data-football-control={action} aria-label={label} aria-pressed={controls.pressed.includes(action)} disabled={disabled}
          className={action === "kick" ? styles.kick : undefined} {...controls.bind(action)}><Icon size={29} aria-hidden /><span>{label}</span></button>;
      })}
    </div>)}
  </div>;
}
