"use client";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { idleControls } from "@/lib/headFootballPhysics";
import { FOOTBALL_KEYS, FootballInput, type FootballAction } from "@/lib/headFootballInput";

export function useFootballControls(root: RefObject<HTMLElement | null>, active: boolean) {
  const state = useRef(new FootballInput()), input = useRef(idleControls());
  const [pressed, setPressed] = useState<FootballAction[]>([]);
  const commit = useCallback(() => {
    const next = state.current.snapshot(); input.current = next;
    setPressed(old => {
      const keys = (Object.keys(next) as FootballAction[]).filter(key => next[key]);
      return old.join() === keys.join() ? old : keys;
    });
  }, []);
  const clear = useCallback(() => { state.current.clear(); commit(); }, [commit]);
  const release = useCallback((e: { pointerId: number }) => { state.current.release(e.pointerId); commit(); }, [commit]);
  const bind = (action: FootballAction) => ({
    onPointerDown(e: ReactPointerEvent<HTMLButtonElement>) {
      if (!active || document.hidden || innerHeight > innerWidth || (e.pointerType === "mouse" && e.button !== 0)) return;
      e.preventDefault(); state.current.press(e.pointerId, action, e.currentTarget); commit();
    },
    onPointerUp: release, onPointerCancel: release, onLostPointerCapture: release,
  });
  useEffect(() => {
    if (!active || !root.current) return;
    const arena = root.current, controller = state.current;
    let landscape = innerWidth >= innerHeight;
    const prevent = (e: Event) => { if (e.cancelable) e.preventDefault(); };
    const down = (e: KeyboardEvent) => {
      if (!FOOTBALL_KEYS[e.code] || document.hidden || innerHeight > innerWidth || (e.target instanceof HTMLElement && e.target.closest("input,textarea,select,[contenteditable=true],a,button:not([data-football-control])"))) return;
      e.preventDefault(); controller.key(e.code, true); commit();
    };
    const up = (e: KeyboardEvent) => { if (FOOTBALL_KEYS[e.code]) { e.preventDefault(); controller.key(e.code, false); commit(); } };
    const visibility = () => { if (document.hidden) clear(); };
    const resize = () => {
      const next = innerWidth >= innerHeight;
      // Safari address-bar/fullscreen height changes must not cancel a held
      // direction. Clear only when changing between portrait and landscape.
      if (next !== landscape) clear(); landscape = next;
    };
    const oldBody = document.body.style.overflow, oldHtml = document.documentElement.style.overscrollBehavior;
    document.body.style.overflow = "hidden"; document.documentElement.style.overscrollBehavior = "none";
    for (const name of ["contextmenu", "selectstart", "dragstart", "touchmove", "gesturestart", "gesturechange"]) arena.addEventListener(name, prevent, { passive: false });
    window.addEventListener("pointerup", release, true); window.addEventListener("pointercancel", release, true); window.addEventListener("lostpointercapture", release, true);
    window.addEventListener("keydown", down); window.addEventListener("keyup", up);
    window.addEventListener("blur", clear); window.addEventListener("pagehide", clear); window.addEventListener("offline", clear); window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      controller.clear(); input.current = idleControls();
      for (const name of ["contextmenu", "selectstart", "dragstart", "touchmove", "gesturestart", "gesturechange"]) arena.removeEventListener(name, prevent);
      window.removeEventListener("pointerup", release, true); window.removeEventListener("pointercancel", release, true); window.removeEventListener("lostpointercapture", release, true);
      window.removeEventListener("keydown", down); window.removeEventListener("keyup", up);
      window.removeEventListener("blur", clear); window.removeEventListener("pagehide", clear); window.removeEventListener("offline", clear); window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", visibility);
      document.body.style.overflow = oldBody; document.documentElement.style.overscrollBehavior = oldHtml;
    };
  }, [root, active, commit, clear, release]);
  return { input, pressed, bind, clear };
}
