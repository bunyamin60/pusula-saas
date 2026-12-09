import type { FootballMatch } from "@/lib/headFootballPhysics";

/** Render-only interpolation. Never changes the host's authoritative simulation. */
export function interpolateFootball(from: FootballMatch, to: FootballMatch, amount: number): FootballMatch {
  if (from.phase !== to.phase || from.scores[0] !== to.scores[0] || from.scores[1] !== to.scores[1]) return to;
  const t = Math.max(0, Math.min(1, amount));
  const body = (a: typeof from.ball, b: typeof to.ball) => ({ ...b, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  return { ...to, ball: body(from.ball, to.ball), players: to.players.map((p, i) => ({ ...p, ...body(from.players[i], p) })) as FootballMatch["players"] };
}
