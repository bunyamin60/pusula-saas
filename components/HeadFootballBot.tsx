"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUp, ChevronLeft, Expand, RotateCcw, Smartphone, Zap } from "lucide-react";
import { BOT_LEVELS, createBotBrain, footballBotControls, type BotDifficulty } from "@/lib/headFootballBot";
import { FIXED_STEP, idleControls, startFootballMatch, stepFootball, type Controls } from "@/lib/headFootballPhysics";
import { drawFootball } from "@/lib/headFootballRenderer";
import styles from "./HeadFootballGame.module.css";

type Action = keyof Controls;
const keyMap: Record<string, Action> = { KeyA: "left", ArrowLeft: "left", KeyD: "right", ArrowRight: "right", KeyW: "jump", ArrowUp: "jump", KeyF: "kick", Space: "kick" };
const initialHud = () => ({ remaining: 60, scores: [0, 0], phase: "countdown", countdown: 3, scorer: null as number | null });

/** Local simulation only. No transport, economic timer or result submission. */
export function HeadFootballBot({ onExit }: { onExit: () => void }) {
  const [difficulty, setDifficulty] = useState<BotDifficulty>("medium");
  const [name, setName] = useState("");
  const [profileName, setProfileName] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [hud, setHud] = useState(initialHud);
  const [pressed, setPressed] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null), root = useRef<HTMLElement>(null);
  const pointers = useRef(new Map<number, Action>()), keys = useRef(new Set<string>()), input = useRef(idleControls());
  const updateInput = useCallback(() => {
    const next = idleControls();
    for (const action of pointers.current.values()) next[action] = true;
    for (const key of keys.current) if (keyMap[key]) next[keyMap[key]] = true;
    input.current = next; setPressed(Object.keys(next).filter(k => next[k as Action]));
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/player/account", { cache: "no-store", credentials: "same-origin", signal: controller.signal }).then(r => r.json()).then(b => {
      if (controller.signal.aborted) return;
      const profile = typeof b.account?.display_name === "string" ? b.account.display_name.trim().slice(0, 32) : "";
      setProfileName(profile); if (profile) setName(profile);
    }).catch(() => { if (!controller.signal.aborted) setProfileName(""); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (round === 0) return;
    const el = canvas.current, context = el?.getContext("2d", { alpha: false });
    if (!el || !context) return;
    const match = startFootballMatch(), brain = createBotBrain(), map = pointers.current, held = keys.current;
    let alive = true, raf = 0, previous = 0, accumulator = 0, lastHud = 0;
    el.focus();
    function empty() { map.clear(); held.clear(); input.current = idleControls(); setPressed([]); }
    function render(now: number) {
      if (!alive || !el || !context) return;
      const active = !document.hidden && innerWidth >= innerHeight;
      const delta = previous ? Math.min((now - previous) / 1000, 0.05) : 0;
      previous = now; accumulator = active ? accumulator + delta : 0;
      while (accumulator >= FIXED_STEP) {
        stepFootball(match, [input.current, footballBotControls(match, brain, difficulty)]);
        accumulator -= FIXED_STEP;
      }
      const rect = el.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
      const w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
      if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
      context.setTransform(w / 1000, 0, 0, h / 500, 0, 0); drawFootball(context, match, "SEN VE BOT. TEK SAHA.");
      if (now - lastHud > 80) {
        setHud(prev => {
          const next = { remaining: Math.ceil(match.remaining), scores: [...match.scores], phase: match.phase, countdown: Math.ceil(match.phaseTime), scorer: match.lastScorer };
          return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
        });
        setPaused(!active); lastHud = now;
      }
      raf = requestAnimationFrame(render);
    }
    function down(e: KeyboardEvent) {
      if (!keyMap[e.code] || (e.target instanceof HTMLElement && e.target.closest("button,a,input"))) return;
      e.preventDefault(); held.add(e.code); updateInput();
    }
    function up(e: KeyboardEvent) { if (keyMap[e.code]) { e.preventDefault(); held.delete(e.code); updateInput(); } }
    const visibility = () => { empty(); previous = 0; accumulator = 0; };
    raf = requestAnimationFrame(render);
    window.addEventListener("keydown", down); window.addEventListener("keyup", up); window.addEventListener("blur", empty); window.addEventListener("resize", empty); document.addEventListener("visibilitychange", visibility);
    return () => {
      alive = false; cancelAnimationFrame(raf); map.clear(); held.clear(); input.current = idleControls();
      window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", empty); window.removeEventListener("resize", empty); document.removeEventListener("visibilitychange", visibility);
    };
  }, [round, difficulty, updateInput]);
  function start() { setHud(initialHud()); setRound(n => n + 1); }
  if (round === 0) return <main className={`${styles.access} ${styles.lobby}`}>
    <header className={styles.lobbyHeader}><button className={styles.textButton} onClick={onExit}>← Oyun modu</button><span className={styles.eyebrow}>KAFE DERBİSİ · BOT</span></header>
    <section className={styles.lobbyCard}>
      <h1>Bota Karşı Oyna</h1><p>Rakibini seç. Sahaya çık.</p>
      <label className={styles.field}>Oyuncu adın<input aria-label="Oyuncu adın" value={name} readOnly={!!profileName} disabled={profileName === null} onChange={e => setName(e.target.value)} maxLength={32} placeholder="Sahada sana ne diyelim?" /></label>
      <fieldset className={styles.botLevels}><legend>Zorluk seviyesi</legend>{(Object.keys(BOT_LEVELS) as BotDifficulty[]).map(level => <button key={level} aria-pressed={difficulty === level} onClick={() => setDifficulty(level)}>{BOT_LEVELS[level].label}</button>)}</fieldset>
      <button className={styles.primary} disabled={!name.trim() || profileName === null} onClick={start}>Maçı başlat</button>
      <small>60 saniye · Tek oyuncu · XP / ödül yok</small>
    </section>
  </main>;
  const botName = `${BOT_LEVELS[difficulty].label} Bot`, names = [name.trim(), botName];
  return <main ref={root} className={styles.game} aria-label="Bota karşı Kafa Topu">
    <header className={styles.header}>
      <button onClick={onExit} aria-label="Oyun moduna dön"><ChevronLeft size={20} /></button>
      <div className={styles.heading}><span>KAFE DERBİSİ</span><strong>Kafa Topu <small>BOT</small></strong></div>
      <div className={styles.scoreboard} aria-label="Maç skoru">
        <span className={`${styles.mint} ${styles.playerName}`}>{names[0]}</span><output aria-label="Nane skoru">{hud.scores[0]}</output>
        <output className={styles.clock} aria-label="Kalan süre">{String(Math.floor(hud.remaining / 60)).padStart(2, "0")}:{String(hud.remaining % 60).padStart(2, "0")}</output>
        <output aria-label="Mercan skoru">{hud.scores[1]}</output><span className={`${styles.coral} ${styles.playerName}`}>{botName}</span>
      </div>
      <button aria-label="Tam ekran" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen().catch(() => {}); else void root.current?.requestFullscreen?.().catch(() => {}); }}><Expand size={18} /></button>
    </header>
    <div className={styles.stage}>
      <canvas ref={canvas} tabIndex={0} className={styles.canvas} aria-label="Bot futbol sahası" />
      <div className={styles.networkStatus}><span>{botName} · {paused ? "Duraklatıldı" : "Yerel maç"}</span><span>XP / ÖDÜL YOK</span></div>
      <div className={`${styles.controls} ${styles.singleControls}`}><fieldset className={styles.mintControls}><legend>{names[0]} · Sen</legend>
        {(["left", "right", "jump", "kick"] as const).map(action => {
          const Icon = { left: ArrowLeft, right: ArrowRight, jump: ArrowUp, kick: Zap }[action], label = { left: "Sola", right: "Sağa", jump: "Zıpla", kick: "Şut" }[action];
          return <button key={action} aria-label={label} aria-pressed={pressed.includes(action)} className={action === "kick" ? styles.kick : undefined} onContextMenu={e => e.preventDefault()}
            onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); pointers.current.set(e.pointerId, action); updateInput(); }}
            onPointerUp={e => { pointers.current.delete(e.pointerId); updateInput(); }} onPointerCancel={e => { pointers.current.delete(e.pointerId); updateInput(); }} onLostPointerCapture={e => { pointers.current.delete(e.pointerId); updateInput(); }}><Icon size={25} /><span>{label}</span></button>;
        })}
      </fieldset></div>
      {hud.phase === "finished" ? <div className={styles.overlay}><section className={styles.dialog} aria-label="Maç sonucu"><span className={styles.eyebrow}>SON DÜDÜK</span><h1>{hud.scores[0] === hud.scores[1] ? "Dostluk kazandı." : `${names[hud.scores[0] > hud.scores[1] ? 0 : 1]} kazandı!`}</h1><p className={styles.finalScore}>{hud.scores[0]} — {hud.scores[1]}</p><button className={styles.primary} onClick={start}><RotateCcw size={18} />Rövanş</button><button className={styles.textButton} onClick={onExit}>Oyun moduna dön</button></section></div> : hud.phase === "countdown" ? <div className={styles.countdown} aria-label="Başlangıç geri sayımı">{hud.countdown}</div> : hud.phase === "goal" ? <div className={styles.goal} role="status"><strong>GOOOL!</strong><span>{names[hud.scorer ?? 0]}</span></div> : null}
    </div>
    <div className={styles.rotate}><Smartphone size={44} /><h2>Sahayı yan çevir.</h2><p>Telefonunu yatay tut.<br />Bot seni sahada bekliyor.</p><button className={styles.textButton} onClick={onExit}>Oyun moduna dön</button></div>
  </main>;
}
