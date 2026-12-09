"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUp, ChevronLeft, Expand, Play, RotateCcw, Smartphone, Zap } from "lucide-react";
import { FootballTransport, footballRequest } from "@/lib/headFootballTransport";
import { parseFootballSnapshot, type FootballRoom } from "@/lib/headFootballRealtime";
import { FIXED_STEP, idleControls, idleInput, startFootballMatch, stepFootball, type Controls, type FootballMatch } from "@/lib/headFootballPhysics";
import { interpolateFootball } from "@/lib/headFootballInterpolation";
import { drawFootball } from "@/lib/headFootballRenderer";
import { reverifyActiveVenueSession } from "@/lib/tableSession";
import styles from "./HeadFootballGame.module.css";

const errors: Record<string, string> = {
  "football-verification-required": "Online oynamak için bu kafede konumunu doğrula.",
  "football-room-not-found": "Oda kapandı veya kod geçersiz. Yeni bir oda seç.",
  "football-room-full": "Bu oda dolu. Başka bir oda seç.",
  "football-capacity": "Sahalar dolu. Birkaç dakika sonra tekrar dene.",
  "football-same-player": "Bu hesap zaten odada. Rakibin kendi hesabıyla katılmalı.",
  "football-name-required": "Oyunda görünecek adını yaz.",
  "football-players-not-ready": "İki oyuncu da hazır olmalı.",
  "football-rate-limited": "Çok hızlı işlem yaptın. Biraz bekleyip tekrar dene.",
  "football-already-in-room": "Zaten bir odadasın. Önce o odadan ayrıl.",
  "game-disabled": "Kafa Topu bu kafede kapalı.",
};
const errorText = (e: unknown) => errors[e instanceof Error ? e.message : ""] ?? "Bağlantı kurulamadı. Lütfen tekrar dene.";
function readRoom(key: string) { try { return sessionStorage.getItem(key); } catch { return null; } }
function saveRoom(key: string, id: string | null) { try { if (id) sessionStorage.setItem(key, id); else sessionStorage.removeItem(key); } catch { /* Recovery can still use the room code. */ } }

export function HeadFootballOnline({ tenantId }: { tenantId: string }) {
  const [room, setRoom] = useState<FootballRoom | null>(null);
  const [rooms, setRooms] = useState<{ id: string; code: string; host_name: string }[]>([]);
  const [name, setName] = useState("");
  const [profileName, setProfileName] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [needsVerification, setNeedsVerification] = useState(false);
  const key = `headfootball-room-v1:${tenantId}`;
  const current = useRef<FootballRoom | null>(null);
  const updateRoom = useCallback((next: FootballRoom | null) => {
    current.current = next; setRoom(next); saveRoom(key, next?.id ?? null);
  }, [key]);
  useEffect(() => {
    let alive = true, polling = false, lastLease = 0, timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    async function poll() {
      if (!alive || polling) return;
      polling = true;
      try {
        const saved = readRoom(key);
        if (!current.current && saved) {
          const b = await footballRequest(tenantId, "connect", { roomId: saved }, controller.signal);
          if (alive) updateRoom(b.room);
        } else if (current.current) {
          const heartbeat = current.current.status === "waiting" && Date.now() - lastLease >= 25000;
          if (heartbeat) lastLease = Date.now();
          const b = await footballRequest(tenantId, heartbeat ? "ticket" : "status", { roomId: current.current.id }, controller.signal);
          if (alive) { current.current = b.room; setRoom(b.room); }
        } else {
          const b = await footballRequest(tenantId, "list", {}, controller.signal);
          if (alive) { setRooms(b.rooms); setError(""); setNeedsVerification(false); }
        }
      } catch (e) {
        if (alive) {
          setError(errorText(e));
          if (e instanceof Error && e.message === "football-verification-required") { setNeedsVerification(true); current.current = null; setRoom(null); }
          if (e instanceof Error && ["football-room-not-found", "football-not-member"].includes(e.message)) updateRoom(null);
        }
      } finally {
        polling = false;
        if (alive) { setLoading(false); timer = setTimeout(poll, document.hidden ? 12000 : 5000); }
      }
    }
    void fetch("/api/player/account", { cache: "no-store", signal: controller.signal }).then(r => r.json()).then(b => {
      if (alive && typeof b.account?.display_name === "string") { setProfileName(b.account.display_name); setName(b.account.display_name); }
    }).catch(() => {});
    void poll();
    return () => { alive = false; clearTimeout(timer); controller.abort(); };
  }, [tenantId, key, updateRoom]);
  async function action(type: string, extra: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const b = await footballRequest(tenantId, type, { ...(room ? { roomId: room.id } : {}), ...extra });
      if (type === "leave") updateRoom(null); else if (b.room) updateRoom(b.room);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  if (room && room.status !== "waiting") return <OnlineArena tenantId={tenantId} room={room} onRoom={updateRoom} onLeave={() => void action("leave")} />;
  return <main className={`${styles.access} ${styles.lobby}`}>
    <header className={styles.lobbyHeader}><Link href={`/${tenantId}`}><ChevronLeft size={19} /> Oyunlar</Link><span className={styles.eyebrow}>KAFE DERBİSİ · ONLINE</span></header>
    <section className={styles.lobbyCard}>
      <span className={styles.eyebrow}>İKİ TELEFON. TEK SAHA.</span><h1>Kafa Topu</h1>
      {room ? <>
        <p>Rakibinle aynı kafede, ayrı telefonlardan oyna.</p>
        <div className={styles.roomCode}><span>ODA KODU</span><strong aria-label="Oda kodun">{room.code}</strong></div>
        <ul className={styles.roster}>{[0, 1].map(side => {
          const p = room.players.find(x => x.side === side);
          return <li key={side}><span className={side === 0 ? styles.mint : styles.coral}>{p?.name ?? "Rakip bekleniyor…"}{side === room.side ? " · Sen" : ""}</span><b>{p ? p.ready ? "Hazır" : "Bekliyor" : "—"}</b></li>;
        })}</ul>
        <button className={styles.primary} disabled={busy || room.players.find(x => x.side === room.side)?.ready} onClick={() => void action("ready")}>Hazırım</button>
        {room.side === 0 && <button className={styles.primary} disabled={busy || room.players.length !== 2 || !room.players.every(p => p.ready)} onClick={() => void action("start")}><Play size={18} /> Maçı başlat</button>}
        <button className={styles.textButton} onClick={() => void action("leave")} disabled={busy}>Odadan ayrıl</button>
      </> : <>
        <p>Aynı kafeden bir rakip bul.<br />Odanı oluştur veya 6 haneli kodla katıl.</p>
        <label className={styles.field}>Oyuncu adın<input aria-label="Oyuncu adın" value={name} readOnly={!!profileName} onChange={e => setName(e.target.value)} maxLength={32} placeholder="Sahada sana ne diyelim?" /></label>
        <button className={styles.primary} disabled={busy || !name.trim()} onClick={() => void action("create", { name: name.trim() })}>Oda oluştur</button>
        <form className={styles.joinForm} onSubmit={e => { e.preventDefault(); void action("join", { code, name: name.trim() }); }}>
          <input aria-label="Oda kodu" inputMode="numeric" pattern="[0-9]{6}" placeholder="6 haneli oda kodu" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
          <button disabled={busy || code.length !== 6 || !name.trim()}>Katıl</button>
        </form>
        <div className={styles.openRooms}><h2>Açık odalar</h2>{loading ? <p>Odalar aranıyor…</p> : rooms.length === 0 ? <p>İlk düdük senden gelsin. Henüz açık oda yok.</p> : rooms.map(r => <button key={r.id} disabled={busy || !name.trim()} onClick={() => void action("join", { roomId: r.id, name: name.trim() })}><span>{r.host_name}</span><b>Katıl →</b></button>)}</div>
      </>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {needsVerification && <button className={styles.primary} disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const result = await reverifyActiveVenueSession({ tenantId });
          if (result.ok && result.table.venueVerified) { setNeedsVerification(false); setError(""); }
          else setError("Konum doğrulanamadı. Konum iznini ve kafeye yakınlığını kontrol et.");
        } finally { setBusy(false); }
      }}>Konumumu doğrula</button>}
      <small>60 saniye · Eğlence maçı · XP / ödül yok</small>
    </section>
  </main>;
}

type Action = keyof Controls;
const keyMap: Record<string, Action> = { KeyA: "left", ArrowLeft: "left", KeyD: "right", ArrowRight: "right", KeyW: "jump", ArrowUp: "jump", KeyF: "kick", Space: "kick" };

function OnlineArena({ tenantId, room, onRoom, onLeave }: { tenantId: string; room: FootballRoom; onRoom: (r: FootballRoom | null) => void; onLeave: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null), root = useRef<HTMLElement>(null);
  const match = useRef(startFootballMatch());
  const input = useRef(idleControls()), peer = useRef(idleControls());
  const pointers = useRef(new Map<number, Action>()), keys = useRef(new Set<string>());
  const framePair = useRef<{ from: FootballMatch; to: FootballMatch; at: number } | null>(null);
  const transport = useRef<FootballTransport | null>(null);
  const identity = useRef("");
  const latestRoom = useRef(room), latestOnRoom = useRef(onRoom);
  useEffect(() => { latestRoom.current = room; latestOnRoom.current = onRoom; });
  const [hud, setHud] = useState({ remaining: 60, scores: [0, 0], phase: "countdown", countdown: 3, scorer: null as number | null });
  const [connection, setConnection] = useState("Bağlanıyor…"), [latency, setLatency] = useState<number | null>(null);
  const [pressed, setPressed] = useState<string[]>([]), [portrait, setPortrait] = useState(false);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const updateInput = useCallback(() => {
    const next = idleControls();
    for (const a of pointers.current.values()) next[a] = true;
    for (const k of keys.current) if (keyMap[k]) next[keyMap[k]] = true;
    input.current = next; setPressed(Object.keys(next).filter(k => next[k as Action]));
  }, []);
  const transportKey = `${room.id}:${room.epoch}:${room.round}`;
  useEffect(() => {
    const el = canvas.current, context = el?.getContext("2d", { alpha: false });
    if (!el || !context) return;
    const map = pointers.current, held = keys.current;
    const initial = latestRoom.current;
    const roomId = initial.id, side = initial.side, round = initial.round;
    let alive = true, connected = false, lastPeer = 0, previous = 0, accumulator = 0, raf = 0, lastHud = 0;
    let seq = initial.checkpoint?.seq ?? 0, lastSaved = 0, saving = false, finishedSaved = false, peerActive = true, hostPaused = false;
    let recoverTimer: ReturnType<typeof setTimeout> | null = null, retries = 0, recovering = false;
    const group = `${roomId}:${round}`;
    if (identity.current !== group) {
      identity.current = group;
      match.current = parseFootballSnapshot(initial.checkpoint?.match) ?? startFootballMatch();
      framePair.current = null;
    }
    const empty = () => { map.clear(); held.clear(); input.current = idleControls(); setPressed([]); };
    async function recover(rotate: boolean) {
      if (!alive || recovering) return;
      recovering = true;
      try {
        const state = await footballRequest(tenantId, "status", { roomId });
        if (state.room.epoch !== initial.epoch || state.room.round !== round || !rotate) { if (alive) latestOnRoom.current(state.room); }
        else { const b = await footballRequest(tenantId, "connect", { roomId }); if (alive) latestOnRoom.current(b.room); }
      } catch (e) { if (alive) setError(errorText(e)); }
      finally { recovering = false; }
    }
    function reconnect(reason = "") {
      if (!alive || recoverTimer) return;
      connected = false; peer.current = idleControls(); empty(); setConnection("Rakibe yeniden bağlanılıyor…");
      if (retries >= 5) { setError("Bağlantı kesildi. Yeniden bağlanmayı dene veya odadan ayrıl."); return; }
      recoverTimer = setTimeout(() => { recoverTimer = null; retries++; void recover(reason !== "football-epoch-changed"); }, Math.min(8000, 1000 * 2 ** retries));
    }
    const socket = new FootballTransport(tenantId, initial, {
      state(snapshot, _seq, paused) {
        if (!alive) return;
        const old = framePair.current?.to ?? snapshot;
        framePair.current = { from: old, to: snapshot, at: performance.now() };
        match.current = snapshot; lastPeer = performance.now(); hostPaused = paused;
      },
      input(controls, active) { if (alive) { peer.current = controls; lastPeer = performance.now(); peerActive = active; } },
      connection(ok, reason) {
        if (!alive) return;
        connected = ok;
        if (ok) { retries = 0; setConnection("Rakip bekleniyor…"); }
        else reconnect(reason);
      },
      latency(ms) { if (alive) setLatency(Math.round(ms)); },
    });
    transport.current = socket;
    void socket.connect().then(next => {
      if (alive && next && next.epoch !== initial.epoch) latestOnRoom.current(next);
    }).catch(() => reconnect());
    const inputTimer = setInterval(() => { if (side === 1 && connected) { const active = !document.hidden && innerWidth >= innerHeight; void socket.sendInput(active ? input.current : idleControls(), active); } }, 200);
    function render(now: number) {
      if (!alive || !el || !context) return;
      const recent = lastPeer > 0 && now - lastPeer < 1800;
      const delta = previous ? Math.min((now - previous) / 1000, 0.1) : 0;
      previous = now;
      const canSimulate = connected && recent && peerActive && !document.hidden && window.innerWidth >= window.innerHeight;
      if (side === 0) {
        accumulator = canSimulate ? accumulator + delta : 0;
        const controls = idleInput(); controls[0] = input.current; controls[1] = recent ? peer.current : idleControls();
        while (accumulator >= FIXED_STEP) { stepFootball(match.current, controls); accumulator -= FIXED_STEP; }
        if (connected) void socket.sendState(match.current, ++seq, !canSimulate);
        if (!saving && connected && recent && ((match.current.phase === "finished" && !finishedSaved) || (now - lastSaved > 6500 && match.current.phase !== "finished"))) {
          saving = true; lastSaved = now;
          const finished = match.current.phase === "finished";
          void footballRequest(tenantId, finished ? "finish" : "checkpoint", { roomId, checkpoint: { match: match.current, seq, round } }).then(() => { if (finished) finishedSaved = true; }).catch(e => { if (alive && e.message !== "football-rate-limited") setError(errorText(e)); }).finally(() => { saving = false; });
        }
      }
      const state = side === 1 && framePair.current ? interpolateFootball(framePair.current.from, framePair.current.to, (now - framePair.current.at) / 100) : match.current;
      const rect = el.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2), w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
      if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
      context.setTransform(w / 1000, 0, 0, h / 500, 0, 0); drawFootball(context, state);
      if (now - lastHud > 100) {
        setHud(prev => {
          const s = match.current, next = { remaining: Math.ceil(s.remaining), scores: [...s.scores], phase: s.phase, countdown: Math.ceil(s.phaseTime), scorer: s.lastScorer };
          return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
        });
        if (connected) setConnection(!recent ? "Rakip bağlantısı bekleniyor…" : (side === 0 ? !canSimulate : hostPaused) ? "Mola · yatay ekranda devam et" : "Bağlı");
        lastHud = now;
      }
      raf = requestAnimationFrame(render);
    }
    function down(e: KeyboardEvent) {
      if (!keyMap[e.code] || (e.target instanceof HTMLElement && e.target.closest("button,a,input"))) return;
      e.preventDefault(); held.add(e.code); updateInput();
    }
    function up(e: KeyboardEvent) { if (keyMap[e.code]) { e.preventDefault(); held.delete(e.code); updateInput(); } }
    const resize = () => { setPortrait(innerHeight > innerWidth); empty(); };
    const visibility = () => { if (document.hidden) empty(); };
    raf = requestAnimationFrame(render);
    window.addEventListener("keydown", down); window.addEventListener("keyup", up); window.addEventListener("blur", empty); window.addEventListener("resize", resize); document.addEventListener("visibilitychange", visibility);
    return () => {
      alive = false; cancelAnimationFrame(raf); clearInterval(inputTimer); if (recoverTimer) clearTimeout(recoverTimer);
      map.clear(); held.clear(); input.current = idleControls(); peer.current = idleControls(); void socket.close();
      window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", empty); window.removeEventListener("resize", resize); document.removeEventListener("visibilitychange", visibility);
    };
  }, [tenantId, transportKey, updateInput]);

  const names = [0, 1].map(side => room.players.find(p => p.side === side)?.name ?? "Rakip");
  async function rematch() {
    if (busy) return; setBusy(true); setError("");
    try { const b = await footballRequest(tenantId, "rematch", { roomId: room.id }); onRoom(b.room); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <main ref={root} className={styles.game} aria-label="Online Kafa Topu">
    <header className={styles.header}>
      <button onClick={onLeave} aria-label="Odadan ayrıl"><ChevronLeft size={20} /></button>
      <div className={styles.heading}><span>KAFE DERBİSİ</span><strong>Kafa Topu <small>ONLINE</small></strong></div>
      <div className={styles.scoreboard} aria-label="Maç skoru">
        <span className={`${styles.mint} ${styles.playerName}`}>{names[0]}</span><output aria-label="Nane skoru">{hud.scores[0]}</output>
        <output className={styles.clock} aria-label="Kalan süre">{String(Math.floor(hud.remaining / 60)).padStart(2, "0")}:{String(hud.remaining % 60).padStart(2, "0")}</output>
        <output aria-label="Mercan skoru">{hud.scores[1]}</output><span className={`${styles.coral} ${styles.playerName}`}>{names[1]}</span>
      </div>
      <button aria-label="Tam ekran" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen().catch(() => {}); else void root.current?.requestFullscreen?.().catch(() => {}); }}><Expand size={18} /></button>
    </header>
    <div className={styles.stage}>
      <canvas ref={canvas} tabIndex={0} className={styles.canvas} aria-label="Online futbol sahası" />
      <div className={styles.networkStatus}><span role="status">{connection}</span>{latency !== null && <output aria-label="Bağlantı gecikmesi">{latency} ms</output>}<span>ODA {room.code} · XP / ÖDÜL YOK</span></div>
      <div className={`${styles.controls} ${styles.singleControls}`}>
        <fieldset className={room.side === 0 ? styles.mintControls : styles.coralControls}><legend>{names[room.side]} · Sen</legend>
          {(["left", "right", "jump", "kick"] as const).map(action => {
            const Icon = { left: ArrowLeft, right: ArrowRight, jump: ArrowUp, kick: Zap }[action];
            const label = { left: "Sola", right: "Sağa", jump: "Zıpla", kick: "Şut" }[action];
            return <button key={action} aria-label={label} aria-pressed={pressed.includes(action)} className={action === "kick" ? styles.kick : undefined} onContextMenu={e => e.preventDefault()}
              onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); pointers.current.set(e.pointerId, action); updateInput(); }}
              onPointerUp={e => { pointers.current.delete(e.pointerId); updateInput(); }} onPointerCancel={e => { pointers.current.delete(e.pointerId); updateInput(); }} onLostPointerCapture={e => { pointers.current.delete(e.pointerId); updateInput(); }}>
              <Icon size={25} /><span>{label}</span>
            </button>;
          })}
        </fieldset>
      </div>
      {hud.phase === "finished" ? <div className={styles.overlay}><section className={styles.dialog} aria-label="Maç sonucu"><span className={styles.eyebrow}>SON DÜDÜK</span><h1>{hud.scores[0] === hud.scores[1] ? "Dostluk kazandı." : `${names[hud.scores[0] > hud.scores[1] ? 0 : 1]} kazandı!`}</h1><p className={styles.finalScore}>{hud.scores[0]} — {hud.scores[1]}</p><button className={styles.primary} disabled={busy || room.players.find(p => p.side === room.side)?.ready} onClick={() => void rematch()}><RotateCcw size={18} />{room.players.find(p => p.side === room.side)?.ready ? "Rakip bekleniyor…" : "Rövanş"}</button><button className={styles.textButton} onClick={onLeave}>Odadan ayrıl</button></section></div> : hud.phase === "countdown" && connection === "Bağlı" ? <div className={styles.countdown}>{hud.countdown}</div> : hud.phase === "goal" ? <div className={styles.goal} role="status"><strong>GOOOL!</strong><span>{names[hud.scorer ?? 0]}</span></div> : null}
      {connection !== "Bağlı" && hud.phase !== "finished" && <div className={styles.connectionBanner}><span>{connection}</span><button onClick={() => void footballRequest(tenantId, "connect", { roomId: room.id }).then(b => onRoom(b.room)).catch(e => setError(errorText(e)))}>Yeniden bağlan</button></div>}
      {error && <p role="alert" className={styles.arenaError}>{error}</p>}
    </div>
    <div className={styles.rotate}><Smartphone size={44} /><h2>Sahayı yan çevir.</h2><p>Telefonunu yatay tut.<br />Maçın kendi telefonundan oynanır.</p><button className={styles.textButton} onClick={onLeave}>Odadan ayrıl</button></div>
    {portrait && <span className={styles.srOnly}>Kontroller yatay ekranda kullanılabilir.</span>}
  </main>;
}
