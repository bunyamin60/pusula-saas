import { idleControls, type Controls } from "@/lib/headFootballPhysics";
export type FootballAction = keyof Controls;
export const FOOTBALL_KEYS: Record<string, FootballAction> = { KeyA: "left", ArrowLeft: "left", KeyD: "right", ArrowRight: "right", KeyW: "jump", ArrowUp: "jump", KeyF: "kick", Space: "kick" };
type Capture = Pick<Element, "setPointerCapture" | "hasPointerCapture" | "releasePointerCapture">;

/** Physical contacts, not button booleans: releasing one finger must never
 * release another finger or a keyboard key holding the same command. */
export class FootballInput {
  private pointers = new Map<number, { action: FootballAction; target: Capture }>();
  private keys = new Set<string>();
  press(id: number, action: FootballAction, target: Capture) {
    this.release(id);
    // A browser may already have cancelled this pointer. Capture failure must
    // fail closed instead of throwing from a React event and leaving input held.
    try { target.setPointerCapture(id); } catch { return false; }
    this.pointers.set(id, { action, target }); return true;
  }
  release(id: number) {
    const pointer = this.pointers.get(id); this.pointers.delete(id);
    try { if (pointer?.target.hasPointerCapture(id)) pointer.target.releasePointerCapture(id); } catch { /* Already cancelled by the UA. */ }
  }
  key(code: string, down: boolean) { if (FOOTBALL_KEYS[code]) { if (down) this.keys.add(code); else this.keys.delete(code); } }
  clear() { this.keys.clear(); for (const id of this.pointers.keys()) this.release(id); }
  snapshot(): Controls {
    const controls = idleControls();
    for (const { action } of this.pointers.values()) controls[action] = true;
    for (const key of this.keys) controls[FOOTBALL_KEYS[key]] = true;
    return controls;
  }
}
