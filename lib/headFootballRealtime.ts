import { FIELD, type FootballMatch, type Controls } from "@/lib/headFootballPhysics";

export type FootballRoom = {
  id: string; code: string; epoch: string; round: number;
  status: "waiting" | "playing" | "finished" | "closed";
  venueId: string; side: 0 | 1; startedAt: string | null;
  checkpoint: { round: number; seq: number; match: FootballMatch } | null;
  players: { side: 0 | 1; name: string; ready: boolean; seenAt: string }[];
};
export function footballTopic(room: Pick<FootballRoom, "id" | "epoch">, suffix: "state" | "input0" | "input1") {
  return `hf:${room.id}:${room.epoch}:${suffix}`;
}
export function parseFootballControls(value: unknown): Controls | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join() !== "jump,kick,left,right" || Object.values(v).some(x => typeof x !== "boolean")) return null;
  return v as Controls;
}
export function parseFootballSnapshot(value: unknown): FootballMatch | null {
  if (!value || typeof value !== "object") return null;
  const s = value as FootballMatch;
  const number = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
  const body = (v: FootballMatch["ball"]) => v && number(v.x, -25, FIELD.width + 25) && number(v.y, -25, FIELD.height) && number(v.vx, -1500, 1500) && number(v.vy, -1500, 1500);
  if (!["countdown", "playing", "goal", "finished"].includes(s.phase) || !number(s.phaseTime, 0, 3) || !number(s.remaining, 0, 60) || !number(s.ticks, 0, 200000) || !Number.isInteger(s.ticks)) return null;
  if (!Array.isArray(s.scores) || s.scores.length !== 2 || !s.scores.every(x => number(x, 0, 999) && Number.isInteger(x)) || ![null, 0, 1].includes(s.lastScorer)) return null;
  if (!Array.isArray(s.players) || s.players.length !== 2 || !s.players.every(p => body(p) && (p.facing === -1 || p.facing === 1) && number(p.kickCooldown, 0, 1) && number(p.kickFlash, 0, 1) && typeof p.jumpHeld === "boolean") || !body(s.ball)) return null;
  // Construct only known fields; packets cannot smuggle identity or privileges.
  return { phase: s.phase, phaseTime: s.phaseTime, remaining: s.remaining, ticks: s.ticks, scores: [s.scores[0], s.scores[1]], lastScorer: s.lastScorer,
    players: s.players.map(p => ({ x: p.x, y: p.y, vx: p.vx, vy: p.vy, facing: p.facing, kickCooldown: p.kickCooldown, kickFlash: p.kickFlash, jumpHeld: p.jumpHeld })) as FootballMatch["players"],
    ball: { x: s.ball.x, y: s.ball.y, vx: s.ball.vx, vy: s.ball.vy } };
}
