import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseCustomerLoyaltyCard } from "@/lib/customerLoyalty";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { LoyaltyError } from "@/lib/merchantLoyaltyServer";

export async function readCustomerLoyaltyCard(
  guestId: string, playerSessionId: string | null, expectedSlug: string,
  client: SupabaseClient = getSupabaseAdmin(),
) {
  const { data, error } = await client.rpc("read_guest_loyalty_card", {
    p_guest_id: guestId, p_player_session_id: playerSessionId,
  });
  if (error) throw error;
  const card = data?.ok === true ? parseCustomerLoyaltyCard(data) : null;
  if (!card) throw new LoyaltyError("loyalty-read-unavailable", 503);
  if (card.venueSlug !== expectedSlug) throw new LoyaltyError("venue-mismatch", 403);
  return card;
}
