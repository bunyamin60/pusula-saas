import type { CustomerVenueModules } from "@/lib/customerVenueModules";

// Recover navigation after browser suspension without weakening server gates.
// Only the signed-cookie session endpoint may renew the existing table context.
export async function loadCustomerVenueModules(
  tenantId: string, signal: AbortSignal, fetcher: typeof fetch = fetch,
): Promise<CustomerVenueModules> {
  const read = () => fetcher(`/api/guest/modules?tenant=${encodeURIComponent(tenantId)}`, {
    cache: "no-store", credentials: "same-origin", signal,
  });
  let response = await read();
  let result = await response.json();
  if (response.status === 401 && result.reason === "guest-session-required") {
    throw new Error("table-qr-required");
  }
  if (response.status === 403 && result.reason === "active_session_required") {
    const renewed = await fetcher("/api/guest/session", {
      method: "POST", credentials: "same-origin", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId, action: "touch" }),
    });
    const session = await renewed.json();
    if (renewed.ok && session.ok === true && !session.table) {
      throw new Error("table-qr-required");
    }
    if (!renewed.ok || session.ok !== true || session.table?.venueSlug !== tenantId) {
      throw new Error("modules-unavailable");
    }
    response = await read();
    result = await response.json();
  }
  if (!response.ok || result.ok !== true || result.venueSlug !== tenantId ||
      typeof result.modules?.gamesEnabled !== "boolean" ||
      typeof result.modules?.loyaltyEnabled !== "boolean") throw new Error("modules-unavailable");
  return result;
}
