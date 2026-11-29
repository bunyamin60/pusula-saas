"use client";

import { DigitalLoyaltyCard } from "@/components/DigitalLoyaltyCard";
import { GuestDock } from "@/components/GuestDock";
import { useGuestModules } from "@/components/GuestModuleProvider";
import { Landing } from "@/components/Landing";
import { LoadingScreen } from "@/components/LoadingScreen";
import { PhoneShell } from "@/components/PhoneShell";
import type { VenueHomeView } from "@/lib/venueHome";

export function CustomerHome(props: {
  view: VenueHomeView;
  onEnterLobby: () => void;
  onBackWelcome: () => void;
}) {
  const { data, failed, needsTableQr, retry } = useGuestModules();
  if (!data) return <LoadingScreen
    message={needsTableQr ? "Masa QR’ı gerekli. Devam etmek için masanızdaki QR kodunu okutun."
      : failed ? "İşletme modülleri şu anda doğrulanamıyor. Lütfen tekrar deneyin." : "İşletme hazırlanıyor..."}
    actionLabel={failed ? "Tekrar dene" : undefined} onAction={failed ? retry : undefined} />;
  const loyaltyOnly = !data.modules.gamesEnabled;
  return (
    <PhoneShell paddedBottom={loyaltyOnly || props.view === "lobby"}>
      {loyaltyOnly ? (
        <main className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
          {data.modules.loyaltyEnabled ? <DigitalLoyaltyCard /> : null}
        </main>
      ) : <Landing {...props} />}
      {loyaltyOnly || props.view === "lobby" ? <GuestDock /> : null}
    </PhoneShell>
  );
}
