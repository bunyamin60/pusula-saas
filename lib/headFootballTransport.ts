"use client";
import { createClient, type RealtimeChannel } from "@supabase/supabase-js";
import { getSupabasePublicEnv } from "@/lib/supabase/env";
import { footballTopic, parseFootballControls, parseFootballSnapshot, type FootballRoom } from "@/lib/headFootballRealtime";
import type { Controls, FootballMatch } from "@/lib/headFootballPhysics";

export async function footballRequest(tenant: string, action: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
  const r = await fetch("/api/headfootball/rooms", { method: "POST", credentials: "same-origin", cache: "no-store", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...extra, tenant, action }) });
  const b = await r.json();
  if (!r.ok || !b.ok) throw Error(b.reason ?? "football-rooms-unavailable");
  return b as { room: FootballRoom; rooms: { id: string; code: string; host_name: string }[]; token: string; expiresAt: string };
}

/** A dedicated socket: never use the shared merchant/Google Supabase client.
 * Topics assign sender authority. Identity/side in packet payloads is ignored. */
export class FootballTransport {
  private client;
  private channels: RealtimeChannel[] = [];
  private room: FootballRoom;
  private closed = false;
  private connected = false;
  private expiresAt = 0;
  private renewFailures = 0;
  private ticketToken: string | null = null;
  private inputSeq = 0;
  private seenInput = -1;
  private seenState = -1;
  private lastInputSent = 0;
  private lastStateSent = 0;
  private lastPeerInputAt = 0;
  private ticketTimer: ReturnType<typeof setTimeout> | null = null;
  private expiresTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(private tenant: string, room: FootballRoom, private callbacks: {
    state: (snapshot: FootballMatch, seq: number, paused: boolean) => void;
    input: (input: Controls, active: boolean) => void;
    connection: (connected: boolean, reason?: string) => void;
    latency?: (roundTripMs: number) => void;
  }) {
    this.room = room;
    const { url, key } = getSupabasePublicEnv();
    this.client = createClient(url, key, { accessToken: async () => this.ticketToken, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, realtime: { params: { eventsPerSecond: 18 } } });
  }
  async connect(reconnect = false) {
    if (this.closed) return;
    const ticket = await footballRequest(this.tenant, reconnect ? "connect" : "ticket", { roomId: this.room.id });
    if (this.closed) return;
    this.room = ticket.room;
    this.ticketToken = ticket.token;
    await this.client.realtime.setAuth(ticket.token);
    const ownInput = footballTopic(this.room, this.room.side === 0 ? "input0" : "input1");
    const state = this.client.channel(footballTopic(this.room, "state"), { config: { private: true, broadcast: { self: false, ack: true } } });
    const controls = this.client.channel(this.room.side === 0 ? footballTopic(this.room, "input1") : ownInput, { config: { private: true, broadcast: { self: false, ack: true } } });
    state.on("broadcast", { event: "snapshot" }, ({ payload }) => {
      if (this.room.side !== 1 || !payload || payload.round !== this.room.round || !Number.isSafeInteger(payload.seq) || payload.seq <= this.seenState) return;
      const snapshot = parseFootballSnapshot(payload.match); if (!snapshot) return;
      this.seenState = payload.seq; this.callbacks.state(snapshot, payload.seq, payload.paused === true);
      if (typeof payload.echoInputAt === "number") {
        const rtt = Date.now() - payload.echoInputAt;
        if (rtt >= 0 && rtt < 10000) this.callbacks.latency?.(rtt);
      }
    });
    controls.on("broadcast", { event: "controls" }, ({ payload }) => {
      if (this.room.side !== 0 || !payload || payload.round !== this.room.round || !Number.isSafeInteger(payload.seq) || payload.seq <= this.seenInput) return;
      const input = parseFootballControls(payload.controls); if (!input) return;
      this.seenInput = payload.seq; this.callbacks.input(input, payload.active !== false);
      if (typeof payload.sentAt === "number") this.lastPeerInputAt = payload.sentAt;
    });
    this.channels = [state, controls];
    const joined = new Set<RealtimeChannel>();
    await Promise.all(this.channels.map(channel => new Promise<void>((resolve, reject) => {
      channel.subscribe(status => {
        if (this.closed) return;
        if (status === "SUBSCRIBED") { joined.add(channel); if (joined.size === 2) { this.connected = true; this.callbacks.connection(true); } resolve(); }
        else if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(status)) { joined.delete(channel); this.connected = false; this.callbacks.connection(false, status); reject(Error("football-connection-failed")); }
      });
    })));
    this.scheduleTicket(ticket.expiresAt);
    return this.room;
  }
  private scheduleTicket(expiresAt: string) {
    if (this.ticketTimer) clearTimeout(this.ticketTimer);
    if (this.expiresTimer) clearTimeout(this.expiresTimer);
    const ttl = Date.parse(expiresAt) - Date.now();
    this.expiresAt = Date.parse(expiresAt);
    this.expiresTimer = setTimeout(() => { this.callbacks.connection(false, "football-ticket-expired"); void this.close(); }, Math.max(0, ttl));
    this.ticketTimer = setTimeout(() => void this.renewTicket(), Math.max(1000, Math.min(25000, ttl - 6000)));
  }
  private async renewTicket() {
    try {
      const t = await footballRequest(this.tenant, "ticket", { roomId: this.room.id });
      if (this.closed) return;
      if (t.room.epoch !== this.room.epoch || t.room.round !== this.room.round) { this.callbacks.connection(false, "football-epoch-changed"); await this.close(); return; }
      this.ticketToken = t.token;
      await this.client.realtime.setAuth(t.token); this.renewFailures = 0; this.scheduleTicket(t.expiresAt);
    } catch (e) {
      if (this.closed) return;
      const denied = e instanceof Error && ["football-verification-required", "venue-mismatch", "game-disabled", "module-disabled", "football-room-not-found", "football-not-member"].includes(e.message);
      if (denied || Date.now() >= this.expiresAt) { this.callbacks.connection(false, "football-verification-required"); await this.close(); return; }
      // Keep the still-valid ticket during a brief network failure. The separate
      // hard-expiry timer always closes transport at exp, even if retry fails.
      const wait = Math.min(6000, 1000 * 2 ** Math.min(++this.renewFailures, 3));
      this.ticketTimer = setTimeout(() => void this.renewTicket(), wait);
    }
  }
  async sendInput(controls: Controls, active = true) {
    if (this.closed || !this.connected || Date.now() >= this.expiresAt || this.channels[1]?.state !== "joined" || this.room.side !== 1 || Date.now() - this.lastInputSent < 60 || !parseFootballControls(controls)) return;
    this.lastInputSent = Date.now();
    return this.channels[1]?.send({ type: "broadcast", event: "controls", payload: { controls, seq: ++this.inputSeq, round: this.room.round, sentAt: Date.now(), active } });
  }
  async sendState(match: FootballMatch, seq: number, paused = false) {
    if (this.closed || !this.connected || Date.now() >= this.expiresAt || this.channels[0]?.state !== "joined" || this.room.side !== 0 || Date.now() - this.lastStateSent < 100 || !parseFootballSnapshot(match)) return;
    this.lastStateSent = Date.now();
    return this.channels[0]?.send({ type: "broadcast", event: "snapshot", payload: { match, seq, round: this.room.round, echoInputAt: this.lastPeerInputAt, sentAt: Date.now(), paused } });
  }
  async close() {
    this.closed = true;
    this.connected = false;
    if (this.ticketTimer) clearTimeout(this.ticketTimer);
    if (this.expiresTimer) clearTimeout(this.expiresTimer);
    await Promise.all(this.channels.map(c => this.client.removeChannel(c)));
    this.client.realtime.disconnect(); this.channels = [];
    this.ticketToken = null;
  }
}
