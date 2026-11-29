export type VenuePackage = "games" | "loyalty";
export type VenueModule = "games" | "loyalty";

export type VenueModuleSettings = {
  venue_id: string;
  package: VenuePackage;
  loyalty_enabled: boolean;
};

export type VenueModuleAccess = {
  package: VenuePackage;
  gamesEnabled: boolean;
  loyaltyEnabled: boolean;
};

export function resolveVenueModules(settings: VenueModuleSettings): VenueModuleAccess {
  return {
    package: settings.package,
    gamesEnabled: settings.package === "games",
    loyaltyEnabled: settings.package === "loyalty" || settings.loyalty_enabled,
  };
}

// Owner input is a preference, never a package or computed entitlement.
export function parseLoyaltyPreference(body: unknown): boolean | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || typeof record.loyaltyEnabled !== "boolean") {
    return null;
  }
  return record.loyaltyEnabled;
}
