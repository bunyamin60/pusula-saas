"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { CustomerVenueModules } from "@/lib/customerVenueModules";
import { loadCustomerVenueModules } from "@/lib/customerVenueModulesClient";

type ModuleState = { tenantId: string; data: CustomerVenueModules | null; failed: boolean; needsTableQr: boolean };
const GuestModuleContext = createContext<{
  data: CustomerVenueModules | null;
  failed: boolean;
  needsTableQr: boolean;
  retry: () => void;
} | null>(null);

export function GuestModuleProvider({ tenantId, children }: { tenantId: string; children: ReactNode }) {
  const [state, setState] = useState<ModuleState | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let controller: AbortController | null = null;
    let inFlight = false;
    let lastStarted = -Infinity;
    const load = async () => {
      if (cancelled || inFlight || Date.now() - lastStarted < 5000) return;
      inFlight = true;
      lastStarted = Date.now();
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 10_000);
      try {
        const result = await loadCustomerVenueModules(tenantId, controller.signal);
        if (!cancelled) setState({ tenantId, data: result, failed: false, needsTableQr: false });
      } catch (error) {
        if (!cancelled) setState({ tenantId, data: null, failed: true,
          needsTableQr: error instanceof Error && error.message === "table-qr-required" });
      } finally {
        window.clearTimeout(timeout);
        inFlight = false;
      }
    };
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    void load();
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true; controller?.abort();
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [attempt, tenantId]);
  const current = state?.tenantId === tenantId ? state : null;
  return (
    <GuestModuleContext.Provider value={{ data: current?.data ?? null, failed: current?.failed ?? false,
      needsTableQr: current?.needsTableQr ?? false,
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
