/** Original local duel rules v1. No DOM, clocks, network or economy dependencies.
 * Feed ordered inputs at FIXED_STEP for identical simulations in future rooms.
 * Coordinates are logical pixels; y increases downwards. */
export const FIELD = { width: 1000, height: 500, floor: 388, goalX: 48, goalTop: 254, playerRadius: 30, ballRadius: 15 } as const;
export const FIXED_STEP = 1 / 120;
export const MATCH_SECONDS = 60;
export type Side = 0 | 1;
export type Controls = { left: boolean; right: boolean; jump: boolean; kick: boolean };
export type DuelInput = [Controls, Controls];
export type Body = { x: number; y: number; vx: number; vy: number };
export type FootballPlayer = Body & { facing: number; kickCooldown: number; kickFlash: number; jumpHeld: boolean };
export type FootballMatch = {
  phase: "ready" | "countdown" | "playing" | "goal" | "finished";
  phaseTime: number; remaining: number; scores: [number, number];
  players: [FootballPlayer, FootballPlayer]; ball: Body; lastScorer: Side | null; ticks: number;
};
export const idleControls = (): Controls => ({ left: false, right: false, jump: false, kick: false });
export const idleInput = (): DuelInput => [idleControls(), idleControls()];
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
function player(x: number, facing: number): FootballPlayer {
  return { x, y: FIELD.floor - FIELD.playerRadius, vx: 0, vy: 0, facing, kickCooldown: 0, kickFlash: 0, jumpHeld: false };
}
export function createFootballMatch(): FootballMatch {
  return { phase: "ready", phaseTime: 0, remaining: MATCH_SECONDS, scores: [0, 0],
    players: [player(260, 1), player(740, -1)], ball: { x: 500, y: 220, vx: 0, vy: 0 }, lastScorer: null, ticks: 0 };
}
export function startFootballMatch(): FootballMatch {
  return { ...createFootballMatch(), phase: "countdown", phaseTime: 3 };
}
function resetKickoff(s: FootballMatch) {
  s.players = [player(260, 1), player(740, -1)];
  s.ball = { x: 500, y: 220, vx: 0, vy: 0 };
}
function score(s: FootballMatch, side: Side) {
  s.scores[side]++;
  s.lastScorer = side;
  s.phase = "goal";
  s.phaseTime = 1.65;
}
function postCollision(b: Body, x: number, y: number) {
  const dx = b.x - x, dy = b.y - y, d = Math.hypot(dx, dy), r = FIELD.ballRadius + 7;
  if (d >= r) return;
  const nx = d > 0 ? dx / d : 1, ny = d > 0 ? dy / d : 0;
  b.x = x + nx * r; b.y = y + ny * r;
  const v = b.vx * nx + b.vy * ny;
  if (v < 0) { b.vx -= 1.82 * v * nx; b.vy -= 1.82 * v * ny; }
}
/** Mutates only the supplied match. One invocation = one fixed simulation tick. */
export function stepFootball(s: FootballMatch, input: DuelInput): void {
  if (s.phase === "ready" || s.phase === "finished") return;
  s.ticks++;
  if (s.phase === "countdown" || s.phase === "goal") {
    s.phaseTime = Math.max(0, s.phaseTime - FIXED_STEP);
    if (s.phaseTime < 1e-8) {
      if (s.phase === "goal") resetKickoff(s);
      s.phase = "playing";
    }
    return;
  }
  s.remaining = Math.max(0, s.remaining - FIXED_STEP);
  if (s.remaining < 1e-8) { s.remaining = 0; s.phase = "finished"; return; }
  const dt = FIXED_STEP;
  for (let i = 0; i < 2; i++) {
    const p = s.players[i], c = input[i], direction = Number(c.right) - Number(c.left);
    const target = direction * 260;
    p.vx += clamp(target - p.vx, -2100 * dt, 2100 * dt);
    if (direction) p.facing = direction;
    if (c.jump && !p.jumpHeld && p.y >= FIELD.floor - FIELD.playerRadius - 0.5) p.vy = -480;
    p.jumpHeld = c.jump;
    p.vy += 1250 * dt;
    p.x = clamp(p.x + p.vx * dt, 78, FIELD.width - 78);
    p.y = Math.min(FIELD.floor - FIELD.playerRadius, p.y + p.vy * dt);
    if (p.y >= FIELD.floor - FIELD.playerRadius) p.vy = 0;
    p.kickCooldown = Math.max(0, p.kickCooldown - dt);
    p.kickFlash = Math.max(0, p.kickFlash - dt);
  }
  // Separate players symmetrically, including airborne collisions.
  const [a, z] = s.players, pdx = z.x - a.x, pdy = z.y - a.y, pd = Math.hypot(pdx, pdy);
  if (pd < FIELD.playerRadius * 2) {
    const sign = pdx >= 0 ? 1 : -1;
    const correction = (Math.sqrt(Math.max(0, 60 * 60 - pdy * pdy)) - Math.abs(pdx)) / 2;
    a.x = clamp(a.x - sign * correction, 78, 922); z.x = clamp(z.x + sign * correction, 78, 922);
  }
  const b = s.ball;
  b.vy += 950 * dt;
  b.vx *= Math.exp(-0.12 * dt);
  b.x += b.vx * dt; b.y += b.vy * dt;
  for (let i = 0; i < 2; i++) {
    const p = s.players[i], c = input[i];
    const dx = b.x - p.x, dy = b.y - p.y, d = Math.hypot(dx, dy);
    if (d < FIELD.playerRadius + FIELD.ballRadius) {
      const nx = d > 0.001 ? dx / d : p.facing, ny = d > 0.001 ? dy / d : -0.2;
      b.x = p.x + nx * 45; b.y = p.y + ny * 45;
      const v = (b.vx - p.vx) * nx + (b.vy - p.vy) * ny;
      if (v < 0) { b.vx -= 1.55 * v * nx; b.vy -= 1.55 * v * ny; }
      if (ny < -0.5) b.vy = Math.min(b.vy, -170);
    }
    if (c.kick && p.kickCooldown === 0) {
      p.kickCooldown = 0.32; p.kickFlash = 0.16;
      if (d < 94 && dx * p.facing > -22) {
        b.vx = p.facing * 630 + p.vx * 0.25;
        b.vy = -240;
      }
    }
  }
  postCollision(b, FIELD.goalX, FIELD.goalTop);
  postCollision(b, FIELD.width - FIELD.goalX, FIELD.goalTop);
  if (b.y + FIELD.ballRadius > FIELD.floor) {
    b.y = FIELD.floor - FIELD.ballRadius;
    b.vy = -Math.abs(b.vy) * 0.68;
    b.vx *= 0.96;
    if (Math.abs(b.vy) < 22) b.vy = 0;
  }
  if (b.y < FIELD.ballRadius + 25) { b.y = FIELD.ballRadius + 25; b.vy = Math.abs(b.vy) * 0.8; }
  const inMouth = b.y - FIELD.ballRadius > FIELD.goalTop + 7;
  if (inMouth && b.x + FIELD.ballRadius < FIELD.goalX) { score(s, 1); return; }
  if (inMouth && b.x - FIELD.ballRadius > FIELD.width - FIELD.goalX) { score(s, 0); return; }
  if (b.x < FIELD.ballRadius) { b.x = FIELD.ballRadius; b.vx = Math.abs(b.vx) * 0.8; }
  if (b.x > FIELD.width - FIELD.ballRadius) { b.x = FIELD.width - FIELD.ballRadius; b.vx = -Math.abs(b.vx) * 0.8; }
  b.vx = clamp(b.vx, -950, 950); b.vy = clamp(b.vy, -850, 850);
}
