import type { VenueModuleAccess } from "@/lib/venueModules";

export type CustomerLoyaltyCard = {
  venueSlug: string;
  venueName: string;
  stampGoal: number;
  rewardDescription: string;
  campaignModel: "PER_ITEM" | "PER_PURCHASE";
  stampCount: number;
  hasAccount: boolean;
  checkedAt: string;
};

export type CustomerVenueModules = {
  venueSlug: string;
  modules: VenueModuleAccess;
};
