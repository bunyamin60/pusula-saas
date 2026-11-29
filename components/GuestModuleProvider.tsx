"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { CustomerVenueModules } from "@/lib/customerVenueModules";

type ModuleState = { tenantId: string; data: CustomerVenueModules | null; failed: boolean };
const GuestModuleContext = createContext<{
  data: CustomerVenueModules | null;
  failed: boolean;
  retry: () => void;
} | null>(null);

export function GuestModuleProvider({ tenantId, children }: { tenantId: string; children: ReactNode }) {
  const [state, setState] = useState<ModuleState | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    void (async () => {
      try {
        const response = await fetch(`/api/guest/modules?tenant=${encodeURIComponent(tenantId)}`, {
          cache: "no-store", signal: controller.signal,
        });
        const result = await response.json();
        if (!response.ok || result.ok !== true || result.venueSlug !== tenantId ||
            typeof result.modules?.gamesEnabled !== "boolean" ||
            typeof result.modules?.loyaltyEnabled !== "boolean") throw new Error("modules-unavailable");
        if (!cancelled) setState({ tenantId, data: result, failed: false });
      } catch {
        if (!cancelled) setState({ tenantId, data: null, failed: true });
      } finally {
        window.clearTimeout(timeout);
      }
    })();
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timeout); };
  }, [attempt, tenantId]);
  const current = state?.tenantId === tenantId ? state : null;
  return (
    <GuestModuleContext.Provider value={{ data: current?.data ?? null, failed: current?.failed ?? false,
      retry: () => { setState(null); setAttempt((value) => value + 1); } }}>
      {children}
    </GuestModuleContext.Provider>
  );
}

export function useGuestModules() {
  const value = useContext(GuestModuleContext);
  if (!value) throw new Error("useGuestModules requires GuestModuleProvider");
  return value;
}
