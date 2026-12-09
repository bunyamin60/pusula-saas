"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useDragControls, useMotionValue } from "framer-motion";
import { X } from "lucide-react";
import { OptionIcon } from "@/components/OptionIcon";
import { usePlayReward } from "@/components/PlayRewardProvider";
import { tenantConfig, type CompassOption, type Recipe } from "@/config/tenant.config";
import {
  getActiveTenantId,
  optionDescOf,
  optionTagOf,
  pusulaFunnelEnabled,
  questionTitleOf,
} from "@/lib/campaignState";
import { matchRecipe } from "@/lib/matchRecipe";
import { getClientPlayReward, getPlayRewardRecipe, syncPlayHeartbeat } from "@/lib/playReward";
import { useCampaign } from "@/lib/useCampaign";
import { weeklyPrizeLabel } from "@/lib/weeklyPrizes";
import { loyaltyNotice } from "@/lib/loyaltyCode";
import { issueCashierCode } from "@/lib/cashier";

type ClaimStep = "congrats" | "compass" | "result";

export function RewardClaimModal() {
  const copy = tenantConfig.copy.playReward;
  const campaign = useCampaign();
  const questions =
    campaign.questions.length > 0
      ? campaign.questions
      : tenantConfig.playReward.questions;
  const funnelOn = pusulaFunnelEnabled(campaign.enabledGames);
  const { claimOpen, closeClaim, claimedCode, redeemedAt, recipeId, sealClaim, targetMinutes, playPrize } =
    usePlayReward();
  const sealedRecipe = getPlayRewardRecipe(recipeId);
  const [step, setStep] = useState<ClaimStep>("congrats");
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [recipe, setRecipe] = useState<Recipe | null>(sealedRecipe);
  const [code, setCode] = useState(claimedCode);
  const [isCodeRevealed, setIsCodeRevealed] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState("");
  const [issuedPrize, setIssuedPrize] = useState<{ id: string; label: string; expiresAt: string } | null>(null);
  const [mounted, setMounted] = useState(false);
  const dragControls = useDragControls();
  const sheetY = useMotionValue(0);
  const sheetReady = useRef(false);

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (claimOpen) sheetY.set(0);
  }, [claimOpen, sheetY]);

  useLayoutEffect(() => {
    if (!claimOpen) {
      sheetReady.current = false;
      setIsCodeRevealed(false);
      return;
    }
    if (sheetReady.current) return;
    sheetReady.current = true;
    setIsCodeRevealed(false);
    setStep("congrats");
    setIndex(0);
    setAnswers({});
    setRecipe(null);
    setCode(claimedCode || getClientPlayReward().claimedCode);
    setIssueError("");
    setIssuedPrize(null);
  }, [claimOpen, claimedCode, recipeId]);

  useEffect(() => {
    if (!claimOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [claimOpen]);

  const question = questions[index];
  const progressLabel = copy.questionProgress
    .replace("{current}", String(Math.min(index + 1, questions.length)))
    .replace("{total}", String(questions.length));

  const result = useMemo(() => {
    if (step !== "result") return null;
    return recipe ?? sealedRecipe;
  }, [recipe, sealedRecipe, step]);

  async function showCashierCode(matched: Recipe | null = null) {
    if (issuing) return;
    if (playPrize) {
      setIssuing(true);
      setIssueError("");
      try {
        const reply = await issueCashierCode(getActiveTenantId());
        setIssuedPrize({ id: playPrize.id, label: weeklyPrizeLabel(playPrize), expiresAt: reply.expiresAt });
        setRecipe(matched);
        setCode(reply.code);
        setIsCodeRevealed(true);
        setStep("result");
        if (matched) sealClaim("", matched.id);
      } catch (error) {
        setIssueError(loyaltyNotice(error instanceof Error ? error.message : "failed"));
      } finally {
        setIssuing(false);
      }
      return;
    }
    let nextCode = claimedCode || getClientPlayReward().claimedCode;
    if (!nextCode) {
      setIssuing(true);
      const synced = await syncPlayHeartbeat(getActiveTenantId(), false);
      nextCode = synced?.claimedCode || getClientPlayReward().claimedCode;
      setIssuing(false);
    }
    if (!nextCode) return;
    sealClaim(nextCode, "campaign");
    setRecipe(null);
    setCode(nextCode);
    setIsCodeRevealed(true);
    setStep("result");
  }

  function openCompass() {
    setIndex(0);
    setAnswers({});
    setStep("compass");
  }

  function choose(option: CompassOption) {
    if (!question) return;
    const choice = option.id || optionTagOf(option);
    const nextAnswers = { ...answers, [question.id]: choice };
    setAnswers(nextAnswers);
    const nextIndex = index + 1;
    if (nextIndex < questions.length) {
      setIndex(nextIndex);
      return;
    }
    const matched = matchRecipe(nextAnswers, campaign);
    if (playPrize) { void showCashierCode(matched); return; }
    sealClaim(claimedCode ?? "", matched.id);
    setRecipe(matched);
    const readyCode = claimedCode || getClientPlayReward().claimedCode;
    if (!readyCode) return;
    setCode(readyCode);
    setIsCodeRevealed(true);
    setStep("result");
  }

  if (!mounted) return null;

  const resultTitle = result?.name || campaign.hook;
  const resultNote = result?.originNote || "";
  const prizeNoLongerAvailable = Boolean(issuedPrize && issuedPrize.id !== playPrize?.id);

  return createPortal(
    <AnimatePresence>
      {claimOpen ? (
        <motion.div
          className="fixed inset-0 z-[100] flex items-end justify-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <button
            type="button"
            onClick={closeClaim}
            aria-label={copy.close}
            className="absolute inset-0 bg-ink/40"
          />
          <motion.section
            role="dialog"
            aria-modal="true"
            aria-labelledby="play-reward-title"
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", stiffness: 340, damping: 32 }}
            style={{ y: sheetY }}
            drag="y"
            dragControls={dragControls}
            dragListener={false}
            dragConstraints={{ top: 0 }}
            dragElastic={0.12}
            dragMomentum={false}
            onDragEnd={(_, info) => {
              if (info.offset.y > 90 || info.velocity.y > 700) {
                closeClaim();
                return;
              }
              sheetY.set(0);
            }}
            className="relative z-10 flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-ink/15 bg-background shadow-lift"
          >
            <div
              className="shrink-0 touch-none px-5 pb-1 pt-3"
              onPointerDown={(event) => dragControls.start(event)}
            >
              <div className="mx-auto h-1.5 w-12 rounded-full bg-surface" />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            <div className="mt-2 flex items-start justify-between gap-3">
              <div className="min-w-0">
                {step === "compass" ? (
                  <p className="font-sans text-xs font-medium tabular-nums text-muted">
                    {progressLabel}
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={closeClaim}
                aria-label={copy.close}
                className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-full border-2 border-ink/20 bg-background text-ink"
              >
                <X className="size-4" />
              </button>
            </div>

            {step === "congrats" ? (
              <div className="pb-2 pt-2">
                <h2
                  id="play-reward-title"
                  className="font-sans text-2xl font-extrabold leading-tight tracking-tight text-ink"
                >
                  {copy.congratsTitle}
                </h2>
                <p className="mt-3 font-sans text-sm font-medium leading-relaxed text-muted">
                  {playPrize ? weeklyPrizeLabel(playPrize) : copy.congratsBody.replace("{minutes}", String(targetMinutes))}
                </p>
                <button
                  type="button"
                  onClick={() => void showCashierCode()}
                  disabled={issuing}
                  className="btn-primary mt-6 w-full disabled:opacity-50"
                >
                  {copy.skipFunnelCta}
                </button>
                {funnelOn ? (
                  <button
                    type="button"
                    onClick={openCompass}
                    className="btn-secondary mt-2.5 w-full"
                  >
                    {copy.startCompass}
                  </button>
                ) : null}
              </div>
            ) : null}

            {step === "compass" && question ? (
              <div className="pb-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    if (index === 0) {
                      setStep(isCodeRevealed ? "result" : "congrats");
                      return;
                    }
                    setIndex(index - 1);
                  }}
                  className="mb-3 inline-flex min-h-12 items-center font-sans text-sm font-semibold text-muted active:scale-95"
                >
                  ← {copy.back}
                </button>
                <h2
                  id="play-reward-title"
                  className="font-sans text-[1.65rem] font-extrabold leading-tight tracking-tight text-ink"
                >
                  {questionTitleOf(question)}
                </h2>
                <div className="mt-5 grid gap-2.5">
                  {question.options.map((option) => {
                    const selected =
                      answers[question.id] === (option.id || optionTagOf(option));
                    return (
                      <button
                        key={option.id}
                        type="button"
                        disabled={issuing}
                        onClick={() => choose(option)}
                        className={`flex min-h-14 items-center gap-3 rounded-2xl border px-4 py-3.5 text-left font-sans font-bold shadow-sm transition hover:brightness-95 active:scale-95 ${
                          selected
                            ? "border-ink/15 bg-surface text-ink"
                            : "border-transparent bg-primary text-on-primary"
                        }`}
                      >
                        <span
                          className={`flex size-10 shrink-0 items-center justify-center rounded-xl ${
                            selected
                              ? "bg-background text-ink"
                              : "bg-ink/10 text-on-primary"
                          }`}
                        >
                          <OptionIcon option={option} className="size-5" />
                        </span>
                        <span className="min-w-0">
                          <span className="block font-sans text-lg font-extrabold leading-tight tracking-tight">
                            {option.label}
                          </span>
                          <span
                            className={`mt-0.5 block font-sans text-sm font-medium leading-snug ${
                              selected ? "text-muted" : "text-on-primary/80"
                            }`}
                          >
                            {optionDescOf(option)}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {step === "result" && code && isCodeRevealed ? (
              <div className="pb-2 pt-1 text-center">
                <h2
                  id="play-reward-title"
                  className="font-sans text-2xl font-extrabold leading-tight tracking-tight text-ink"
                >
                  {result ? resultTitle : copy.congratsTitle}
                </h2>
                {result && resultNote ? (
                  <p className="mt-2 font-sans text-sm font-medium text-muted">{resultNote}</p>
                ) : null}
                {issuedPrize && <p className="mt-2 font-bold">{issuedPrize.label}</p>}
                <div className="relative mt-4 overflow-hidden rounded-3xl border border-ink/15 bg-primary px-4 py-5">
                  <p className="font-sans text-[11px] font-semibold uppercase tracking-[0.16em] text-on-primary">
                    {copy.couponLabel}
                  </p>
                  <p className="mt-2 break-all font-mono text-xl font-black tracking-[0.08em] text-on-primary">
                    {prizeNoLongerAvailable ? "Ödül artık kullanılamıyor" : code}
                  </p>
                  {redeemedAt ? (
                    <span className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 -rotate-12 rounded-xl border-4 border-red-500/90 px-4 py-2 font-sans text-2xl font-black uppercase tracking-[0.18em] text-red-500">
                      {copy.couponUsedStamp}
                    </span>
                  ) : null}
                </div>
                <p className="mt-3 font-sans text-sm font-medium leading-snug text-muted">
                  {issuedPrize ? `Kod ${new Date(issuedPrize.expiresAt).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Istanbul" })} saatine kadar geçerli.` : redeemedAt ? copy.couponUsedBody : copy.couponHint}
                </p>
                {issuedPrize && !prizeNoLongerAvailable && <button type="button" disabled={issuing} className="btn-secondary mt-2 w-full" onClick={() => void showCashierCode(result)}>Yeni kod al</button>}
                {funnelOn && !redeemedAt ? (
                  <button
                    type="button"
                    onClick={openCompass}
                    className="btn-secondary mt-4 w-full"
                  >
                    {result ? copy.resultCompassAgainCta : copy.resultCompassCta}
                  </button>
                ) : null}
                <GoogleOptionalLink />
              </div>
            ) : null}
            {issueError && <p className="mt-3 text-sm text-muted" role="alert">{issueError}</p>}
            </div>
          </motion.section>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}

function GoogleOptionalLink() {
  const copy = tenantConfig.copy.playReward;
  const campaign = useCampaign();
  const href = campaign.googleReviewUrl || tenantConfig.reward.googleReviewUrl;
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="mt-3 inline-flex min-h-12 items-center gap-2 rounded-full border-2 border-[var(--border)] bg-[var(--card-surface)] px-4 py-2.5 font-sans text-xs font-bold text-[var(--text-headline)] transition hover:brightness-95 active:scale-95"
    >
      <GoogleMark />
      {copy.googleOptional}
    </a>
  );
}

function GoogleMark() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-4 shrink-0"
      aria-hidden
    >
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z"
      />
    </svg>
  );
}
