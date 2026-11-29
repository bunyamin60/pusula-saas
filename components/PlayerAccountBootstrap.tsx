"use client";

import { useEffect } from "react";
import { useDuel } from "@/components/DuelProvider";
import { loadPlayerAccount } from "@/lib/customerProfile";

export function PlayerAccountBootstrap() {
  const { chooseIdentity, player } = useDuel();

  useEffect(() => {
    let cancelled = false;
    void loadPlayerAccount().then((account) => {
      if (cancelled || !account?.displayName) return;
      chooseIdentity({ nickname: account.displayName, avatar: player.avatar });
    });
    return () => {
      cancelled = true;
    };
  }, [chooseIdentity, player.avatar]);

  return null;
}
