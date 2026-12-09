"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUp, ChevronLeft, Expand, Pause, Play, RotateCcw, Smartphone, Zap } from "lucide-react";
import { syncGuestTableSession } from "@/lib/tableSession";
import { createFootballMatch, startFootballMatch, stepFootball, idleInput, FIXED_STEP, type Controls, type Side, type FootballMatch } from "@/lib/headFootballPhysics";
import { drawFootball } from "@/lib/headFootballRenderer";
import styles from "./HeadFootballGame.module.css";

// Intentionally outside GuestProviders/GameContainer: those start economic
// timers. This local-only game has no XP, score submission or reward lifecycle.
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
        // never requests or fabricates venue verification for this local duel.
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
  if (access === "allowed") return <HeadFootballGame home={`/${tenantId}`} />;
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

type Action = keyof Controls;
const keys: Record<string, [Side, Action]> = {
  KeyA: [0, "left"], KeyD: [0, "right"], KeyW: [0, "jump"], KeyF: [0, "kick"],
  ArrowLeft: [1, "left"], ArrowRight: [1, "right"], ArrowUp: [1, "jump"], Slash: [1, "kick"],
};
function HeadFootballGame({ home }: { home: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const match = useRef(createFootballMatch());
  const input = useRef(idleInput());
  const pointers = useRef(new Map<number, [Side, Action]>());
  const heldKeys = useRef(new Set<string>());
  const paused = useRef(false);
  const [hud, setHud] = useState({ phase: "ready" as FootballMatch["phase"], remaining: 60, scores: [0, 0], countdown: 3, lastScorer: null as Side | null });
  const [isPaused, setPaused] = useState(false);
  const [pressed, setPressed] = useState<string[]>([]);
  const [fullscreenError, setFullscreenError] = useState(false);
  function updateInput() {
    const next = idleInput();
    for (const [side, action] of pointers.current.values()) next[side][action] = true;
    for (const key of heldKeys.current) { const mapped = keys[key]; if (mapped) next[mapped[0]][mapped[1]] = true; }
    input.current = next;
    setPressed(next.flatMap((p, side) => Object.entries(p).filter(([, v]) => v).map(([k]) => `${side}-${k}`)));
  }
  useEffect(() => {
    const element = canvas.current, c = element?.getContext("2d", { alpha: false });
    if (!element || !c) return;
    const pointerMap = pointers.current, keySet = heldKeys.current;
    let frame = 0, previous = 0, accumulator = 0, lastHud = 0;
    const resetInputs = () => { pointers.current.clear(); heldKeys.current.clear(); input.current = idleInput(); setPressed([]); };
    const suspend = () => {
      resetInputs(); paused.current = true; setPaused(true);
    };
    const visibility = () => { if (document.hidden) suspend(); };
    const resize = () => { if (window.innerHeight > window.innerWidth) suspend(); };
    function keyDown(e: KeyboardEvent) {
      if (!keys[e.code] || (e.target instanceof HTMLElement && e.target.closest("button,a,input"))) return;
      e.preventDefault(); heldKeys.current.add(e.code); updateInput();
    }
    function keyUp(e: KeyboardEvent) {
      if (!keys[e.code]) return;
      e.preventDefault(); heldKeys.current.delete(e.code); updateInput();
    }
    function render(now: number) {
      if (!element || !c) return;
      const rect = element.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
      if (element.width !== w || element.height !== h) { element.width = w; element.height = h; }
      const delta = previous ? Math.min((now - previous) / 1000, 0.1) : 0;
      previous = now;
      const running = !paused.current && !document.hidden && window.innerWidth >= window.innerHeight;
      accumulator = running ? accumulator + delta : 0;
      while (accumulator >= FIXED_STEP) { stepFootball(match.current, input.current); accumulator -= FIXED_STEP; }
      c.setTransform(w / 1000, 0, 0, h / 500, 0, 0); drawFootball(c, match.current);
      if (now - lastHud > 80) {
        const s = match.current;
        const next = { phase: s.phase, remaining: Math.ceil(s.remaining), scores: [...s.scores], countdown: Math.ceil(s.phaseTime), lastScorer: s.lastScorer };
        setHud(prev => prev.phase === next.phase && prev.remaining === next.remaining && prev.countdown === next.countdown && prev.lastScorer === next.lastScorer && prev.scores[0] === next.scores[0] && prev.scores[1] === next.scores[1] ? prev : next);
        lastHud = now;
      }
      frame = requestAnimationFrame(render);
    }
    frame = requestAnimationFrame(render);
    document.addEventListener("keydown", keyDown); document.addEventListener("keyup", keyUp);
    document.addEventListener("visibilitychange", visibility); window.addEventListener("blur", suspend); window.addEventListener("resize", resize);
    return () => {
      cancelAnimationFrame(frame); pointerMap.clear(); keySet.clear(); input.current = idleInput();
      document.removeEventListener("keydown", keyDown); document.removeEventListener("keyup", keyUp);
      document.removeEventListener("visibilitychange", visibility); window.removeEventListener("blur", suspend); window.removeEventListener("resize", resize);
    };
  }, []); // The simulation, held inputs and pause flag live in stable refs.

  function newMatch() {
    match.current = startFootballMatch(); input.current = idleInput(); pointers.current.clear(); heldKeys.current.clear();
    paused.current = false; setPaused(false); setPressed([]);
    // Keyboard controls work after clicking the start/rematch button.
    canvas.current?.focus();
  }
  function togglePause() { paused.current = !paused.current; setPaused(paused.current); input.current = idleInput(); pointers.current.clear(); heldKeys.current.clear(); setPressed([]); canvas.current?.focus(); }
  const teams = ["Nane", "Mercan"];
  return <main ref={stage} className={styles.game} aria-label="Yerel Kafa Topu">
    <header className={styles.header}>
      <Link href={home} aria-label="Oyunlara dön"><ChevronLeft size={20} /></Link>
      <div className={styles.heading}><span>KAFE DERBİSİ</span><strong>Kafa Topu <small>2 KİŞİ · YEREL</small></strong></div>
      <div className={styles.scoreboard} aria-label="Maç skoru">
        <span className={styles.mint}>NANE</span><output aria-label="Nane skoru">{hud.scores[0]}</output>
        <output className={styles.clock} aria-label="Kalan süre">{String(Math.floor(hud.remaining / 60)).padStart(2, "0")}:{String(hud.remaining % 60).padStart(2, "0")}</output>
        <output aria-label="Mercan skoru">{hud.scores[1]}</output><span className={styles.coral}>MERCAN</span>
      </div>
      <button aria-label={isPaused ? "Maça devam et" : "Maçı duraklat"} onClick={togglePause}>{isPaused ? <Play size={18} /> : <Pause size={18} />}</button>
      <button aria-label="Tam ekran" onClick={async () => {
        try { if (document.fullscreenElement) await document.exitFullscreen(); else if (stage.current?.requestFullscreen) await stage.current.requestFullscreen(); else setFullscreenError(true); } catch { setFullscreenError(true); }
      }}><Expand size={18} /></button>
    </header>
    <div className={styles.stage}>
      <canvas ref={canvas} tabIndex={0} className={styles.canvas} aria-label="Futbol sahası. Nane: A D hareket, W zıplama, F şut. Mercan: ok tuşları ve / şut." />
      <span className={styles.localNote}>ARKADAŞINLA OYNA · XP / ÖDÜL YOK</span>
      <div className={styles.controls}>
        {([0, 1] as const).map(side => <fieldset key={side} className={side === 0 ? styles.mintControls : styles.coralControls}>
          <legend>{teams[side]} <span>{side === 0 ? "A D · W · F" : "← → · ↑ · /"}</span></legend>
          {(["left", "right", "jump", "kick"] as const).map(action => {
            const labels = { left: "sola", right: "sağa", jump: "zıpla", kick: "şut" };
            const Icon = { left: ArrowLeft, right: ArrowRight, jump: ArrowUp, kick: Zap }[action];
            return <button key={action} type="button" aria-label={`${teams[side]} ${labels[action]}`} aria-pressed={pressed.includes(`${side}-${action}`)} className={action === "kick" ? styles.kick : undefined}
              onContextMenu={e => e.preventDefault()}
              onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); pointers.current.set(e.pointerId, [side, action]); updateInput(); }}
              onPointerUp={e => { pointers.current.delete(e.pointerId); updateInput(); }}
              onPointerCancel={e => { pointers.current.delete(e.pointerId); updateInput(); }}
              onLostPointerCapture={e => { pointers.current.delete(e.pointerId); updateInput(); }}>
              <Icon size={23} strokeWidth={2.8} /><span>{action === "jump" ? "ZIPLA" : action === "kick" ? "ŞUT" : ""}</span>
            </button>;
          })}
        </fieldset>)}
      </div>
      {hud.phase === "ready" ? <div className={styles.overlay}><section className={styles.dialog} aria-label="Maça hazırlan">
        <span className={styles.eyebrow}>TEK EKRANDA BÜYÜK REKABET</span><h1>Bir masa.<br /><em>İki kaptan.</em></h1>
        <p>Nane mi, Mercan mı? Telefonu yatay tut,<br />bir taraf seç ve sahaya çık.</p>
        <div className={styles.pills}><span>60 saniye</span><span>2 oyuncu</span><span>Yerel maç</span></div>
        <button className={styles.primary} onClick={newMatch}><Play size={19} fill="currentColor" /> Maçı başlat</button>
        <small>Koş · zıpla · şut çek. En çok golü atan kazanır.</small>
      </section></div> : hud.phase === "finished" ? <div className={styles.overlay}><section className={styles.dialog} aria-label="Maç sonucu">
        <span className={styles.eyebrow}>SON DÜDÜK</span><h1>{hud.scores[0] === hud.scores[1] ? "Dostluk kazandı." : `${teams[hud.scores[0] > hud.scores[1] ? 0 : 1]} kazandı!`}</h1>
        <p className={styles.finalScore}>{hud.scores[0]} <span>—</span> {hud.scores[1]}</p>
        <button className={styles.primary} onClick={newMatch}><RotateCcw size={19} /> Rövanş</button><Link href={home}>Oyunlara dön</Link>
      </section></div> : isPaused ? <div className={styles.overlay}><section className={styles.dialog} aria-label="Maç duraklatıldı"><span className={styles.eyebrow}>KISA BİR MOLA</span><h2>Maç seni bekliyor.</h2><button className={styles.primary} onClick={togglePause}><Play size={19} /> Devam et</button></section></div> : hud.phase === "countdown" ? <div className={styles.countdown} aria-live="polite">{hud.countdown || "BAŞLA!"}</div> : hud.phase === "goal" ? <div className={styles.goal} role="status"><strong>GOOOL!</strong><span>{teams[hud.lastScorer ?? 0]}</span></div> : null}
    </div>
    {fullscreenError && <button className={styles.fullscreenNote} onClick={() => setFullscreenError(false)}>Tam ekran bu tarayıcıda desteklenmiyor. Yatay ekranda oynamaya devam edebilirsin. Kapat</button>}
    <div className={styles.rotate}><Smartphone size={44} /><h2>Sahayı yan çevir.</h2><p>İki oyuncuya da yer açmak için<br />telefonunu yatay tut.</p><Link href={home}>Oyunlara dön</Link></div>
  </main>;
}
