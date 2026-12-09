import { FIELD, FIXED_STEP, idleControls, idleInput, stepFootball, type Controls, type FootballMatch } from "@/lib/headFootballPhysics";

export type BotDifficulty = "easy" | "medium" | "hard";
export const BOT_LEVELS = {
  easy: { label: "Kolay", reactionMs: 340, horizon: 0.16, aimError: 65, mistakeRate: 0.24 },
  medium: { label: "Orta", reactionMs: 180, horizon: 0.38, aimError: 28, mistakeRate: 0.10 },
  hard: { label: "Zor", reactionMs: 90, horizon: 0.62, aimError: 8, mistakeRate: 0.025 },
} as const;
export type BotBrain = { nextTick: number; decidedAt: number; controls: Controls };
export const createBotBrain = (): BotBrain => ({ nextTick: 0, decidedAt: 0, controls: idleControls() });

/** Predict with the same gravity, bounce, collisions and goal rules. Never
 * mutate live state or give the bot powers beyond the four player controls. */
export function predictFootballBall(match: FootballMatch, seconds: number) {
  const copy: FootballMatch = { ...match, scores: [...match.scores], ball: { ...match.ball }, players: [{ ...match.players[0] }, { ...match.players[1] }] };
  const input = idleInput();
  for (let i = 0; i < Math.ceil(Math.min(0.7, Math.max(0, seconds)) / FIXED_STEP) && copy.phase === "playing"; i++) stepFootball(copy, input);
  return { ...copy.ball };
}

/** Bot is always the coral player (side 1). Time is simulation ticks, so
 * background tabs/pauses cannot improve its reactions. RNG is injectable only
 * for deterministic unit tests; production uses local Math.random. */
export function footballBotControls(match: FootballMatch, brain: BotBrain, difficulty: BotDifficulty, random: () => number = Math.random): Controls {
  if (match.phase !== "playing") { brain.controls = idleControls(); brain.nextTick = match.ticks; return idleControls(); }
  if (match.ticks >= brain.nextTick) {
    const level = BOT_LEVELS[difficulty], player = match.players[1], ball = match.ball;
    const future = predictFootballBall(match, level.horizon);
    const danger = ball.vx > 80 && ball.x > FIELD.width * 0.52;
    // Stay goal-side of the expected interception point; close play uses the
    // present ball position rather than chasing a distant prediction.
    const close = Math.abs(ball.x - player.x) < 115;
    let target = (close ? ball.x : future.x) + (danger ? 35 : 53);
    target += (random() * 2 - 1) * level.aimError;
    target = Math.max(105, Math.min(910, target));
    const miss = random() < level.mistakeRate;
    const dx = ball.x - player.x, dy = ball.y - player.y;
    const controls = idleControls();
    if (!miss) {
      controls.left = target < player.x - 12;
      controls.right = target > player.x + 12;
      // Face the opponent's goal before striking, never kick through a wall
      // or alter ball velocity directly. Jump is a short press, not auto-hop.
      controls.kick = dx < 8 && dx > -92 && Math.hypot(dx, dy) < 94 && (controls.left || player.facing === -1);
      const incomingHigh = Math.abs(future.x - player.x) < 110 && future.y < player.y - 25 && future.y > player.y - 175;
      controls.jump = player.y >= FIELD.floor - FIELD.playerRadius - 0.5 && ((Math.abs(dx) < 110 && dy < -30 && dy > -180) || (danger && incomingHigh));
    }
    brain.controls = controls; brain.decidedAt = match.ticks;
    brain.nextTick = match.ticks + Math.ceil(level.reactionMs * (0.9 + random() * 0.2) / (FIXED_STEP * 1000));
  }
  return { ...brain.controls, jump: brain.controls.jump && (match.ticks - brain.decidedAt) * FIXED_STEP < 0.08 };
}
