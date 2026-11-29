"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { CustomerAuthModal } from "@/components/CustomerAuthModal";
import { GuestAvatarImage } from "@/components/GuestAvatarImage";
import { GuestShell } from "@/components/GuestShell";
import { PlayerAccountSecurity } from "@/components/PlayerAccountSecurity";
import { useDuel } from "@/components/DuelProvider";
import { usePlayReward } from "@/components/PlayRewardProvider";
import { tenantConfig } from "@/config/tenant.config";
import { getActiveTenantId } from "@/lib/campaignState";
import {
  loadPlayerAccount,
  readCustomerProfile,
  type CustomerProfile,
} from "@/lib/customerProfile";
import { getActiveTableLabel } from "@/lib/tableSession";
import { useCampaign } from "@/lib/useCampaign";

export default function ProfilePage() {
  const params = useParams<{ tenant?: string }>();
  const tenantId = params.tenant ?? getActiveTenantId();

  return (
    <GuestShell tenantId={tenantId}>
      <ProfileCard />
    </GuestShell>
  );
}

function ProfileCard() {
  const params = useParams<{ tenant?: string }>();
  const tenantId = params.tenant ?? getActiveTenantId();
  const { player, chooseIdentity } = useDuel();
  const { claimedCode } = usePlayReward();
  const campaign = useCampaign();
  const copy = tenantConfig.copy.landing;
  const tableName = getActiveTableLabel(tenantId);
  const [saved, setSaved] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [profile, setProfile] = useState<CustomerProfile | null>(
    readCustomerProfile,
  );

  useEffect(() => {
    let cancelled = false;
    void loadPlayerAccount().then((account) => {
      if (cancelled || !account?.displayName) return;
      const next = {
        name: account.displayName,
        avatarUrl: account.avatarKey,
      };
      setProfile(next);
      chooseIdentity({ nickname: next.name, avatar: player.avatar });
    });
    return () => {
      cancelled = true;
    };
  }, [chooseIdentity, player.avatar]);

  async function saveToPhone() {
    if (!claimedCode) return;
    setSaveFailed(false);
    const text = `${campaign.brandName || tenantConfig.brand.name} · ${copy.profileCouponsLabel}: ${claimedCode}`;
    try {
      if (navigator.share) {
        await navigator.share({ title: copy.profileSave, text });
        setSaved(true);
        return;
      }
    } catch {
      // Fall through to clipboard when share is cancelled or unavailable.
    }
    try {
      await navigator.clipboard.writeText(claimedCode);
      setSaved(true);
    } catch {
      setSaved(false);
      setSaveFailed(true);
    }
  }

  return (
    <section className="flex flex-col gap-3">
      <h1 className="font-sans text-lg font-extrabold tracking-tight text-[var(--text-headline)]">
        {copy.dock.profile}
      </h1>

      <article className="rounded-3xl border border-[var(--card-border)] bg-[var(--card-surface)] p-5 shadow-sm">
        <div className="flex items-center gap-4">
          {profile?.avatarUrl ? (
            <span className="relative size-20 shrink-0 overflow-hidden rounded-full border-4 border-[var(--bg-canvas)] shadow-md">
              <GuestAvatarImage src={profile.avatarUrl} sizes="80px" />
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <h2 className="font-sans text-2xl font-extrabold tracking-tight text-[var(--text-headline)]">
              {profile ? profile.name : copy.profileGuest}
            </h2>
            <p className="mt-2 font-sans text-sm font-medium leading-relaxed text-[var(--text-body)]">
              {copy.profileLead}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setAuthOpen(true)}
          className="btn-primary mt-4 w-full"
        >
          {profile ? "Profili düzenle" : "Profil oluştur"}
        </button>
      </article>

      <PlayerAccountSecurity
        onRecovered={(account) => {
          if (!account.displayName) return;
          const next = {
            name: account.displayName,
            avatarUrl: account.avatarKey,
          };
          setProfile(next);
          chooseIdentity({ nickname: next.name, avatar: player.avatar });
        }}
        onLoggedOut={() => {
          setProfile(null);
          chooseIdentity({ nickname: copy.profileGuest, avatar: player.avatar });
        }}
      />

      <article className="rounded-3xl border border-[var(--card-border)] bg-[var(--bg-canvas)] p-5 shadow-sm">
        <p className="font-sans text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--text-body)]">
          {copy.profileTableLabel}
        </p>
        <p className="mt-1.5 font-sans text-lg font-extrabold text-[var(--text-headline)]">
          {tableName}
        </p>
      </article>

      <article className="rounded-3xl border border-[var(--card-border)] bg-[var(--bg-canvas)] p-5 shadow-sm">
        <p className="font-sans text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--text-body)]">
          {copy.profileCouponsLabel}
        </p>
        {claimedCode ? (
          <p className="mt-3 rounded-2xl bg-[var(--card-surface)] px-4 py-3 font-mono text-2xl font-black tracking-[0.12em] text-[var(--text-headline)]">
            {claimedCode}
          </p>
        ) : (
          <p className="mt-2 font-sans text-sm font-medium leading-relaxed text-[var(--text-body)]">
            {copy.profileCouponsEmpty}
          </p>
        )}
      </article>

      <button
        type="button"
        onClick={saveToPhone}
        disabled={!claimedCode}
        className="btn-primary min-h-12 w-full disabled:cursor-not-allowed disabled:opacity-40"
      >
        {saved && claimedCode ? copy.profileSaveDone : copy.profileSave}
      </button>
      {saveFailed ? (
        <p className="font-sans text-sm font-medium text-[var(--text-body)]">
          {copy.profileSaveFailed}
        </p>
      ) : null}

      <CustomerAuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onSaved={(next) => {
          setProfile(next);
          chooseIdentity({ nickname: next.name, avatar: player.avatar });
        }}
      />
    </section>
  );
}
