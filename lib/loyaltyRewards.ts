import { normalizeLoyaltyCode } from "@/lib/loyaltyCode";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isModel=(value: unknown): value is "PER_ITEM"|"PER_PURCHASE" => value==="PER_ITEM"||value==="PER_PURCHASE";

export function parseRewardRedemption(body: unknown) {
  if(!body||typeof body!=="object"||Array.isArray(body)) return null;
  const r=body as Record<string,unknown>, code=normalizeLoyaltyCode(r.customerCode);
  if(Object.keys(r).some(k=>!["customerCode","rewardId","idempotencyKey","redemptionReference","ownerConfirmed"].includes(k))||
    !code||typeof r.rewardId!=="string"||!UUID.test(r.rewardId)||typeof r.idempotencyKey!=="string"||!UUID.test(r.idempotencyKey)||
    typeof r.redemptionReference!=="string"||r.redemptionReference.trim().length<1||r.redemptionReference.trim().length>120||r.ownerConfirmed!==true) return null;
  return {customerCode:code,rewardId:r.rewardId,idempotencyKey:r.idempotencyKey,redemptionReference:r.redemptionReference.trim(),ownerConfirmed:true as const};
}
export function parseLoyaltyCampaign(body: unknown) {
  if(!body||typeof body!=="object"||Array.isArray(body)) return null;
  const r=body as Record<string,unknown>;
  if(Object.keys(r).some(k=>!["stampGoal","rewardDescription","campaignModel","ownerConfirmed"].includes(k))||
    typeof r.stampGoal!=="number"||!Number.isInteger(r.stampGoal)||r.stampGoal<1||r.stampGoal>30||
    typeof r.rewardDescription!=="string"||!r.rewardDescription.trim()||r.rewardDescription.trim().length>500||
    !isModel(r.campaignModel)||r.ownerConfirmed!==true) return null;
  return {stampGoal:r.stampGoal,rewardDescription:r.rewardDescription.trim(),campaignModel:r.campaignModel};
}
function parseRewardList(value: unknown) {
  if(!value||typeof value!=="object"||Array.isArray(value)) return null;
  const r=value as Record<string,unknown>;
  if(typeof r.availableRewardsCount!=="number"||
    !Number.isSafeInteger(r.availableRewardsCount)||r.availableRewardsCount<0||!Array.isArray(r.availableRewards)||
    r.availableRewards.length>50||r.availableRewardsCount<r.availableRewards.length) return null;
  const rewards=[];
  for(const item of r.availableRewards) {
    if(!item||typeof item!=="object"||typeof item.rewardId!=="string"||!UUID.test(item.rewardId)||
      !Number.isInteger(item.stampGoal)||item.stampGoal<1||item.stampGoal>30||typeof item.rewardDescription!=="string"||
      !item.rewardDescription.trim()||item.rewardDescription.length>500||!isModel(item.campaignModel)||
      typeof item.earnedAt!=="string"||!Number.isFinite(Date.parse(item.earnedAt))) return null;
    rewards.push({rewardId:item.rewardId as string,stampGoal:item.stampGoal as number,rewardDescription:item.rewardDescription as string,
      campaignModel:item.campaignModel,earnedAt:item.earnedAt as string});
  }
  return {availableRewardsCount:r.availableRewardsCount,availableRewards:rewards,
    hasMore:r.availableRewardsCount>rewards.length};
}

export function parseLoyaltyRewards(value: unknown) {
  const rewards = parseRewardList(value);
  const r = value as Record<string, unknown> | null;
  if (!rewards || typeof r?.venueSlug !== "string" || !r.venueSlug) return null;
  return { venueSlug: r.venueSlug, ...rewards };
}

// Shared projection for the owner preview and the atomic redemption receipt.
// Missing reward schema is an error, never an invented empty reward list.
export function parseCashierCustomer(value: unknown) {
  const rewards = parseRewardList(value);
  const r = value as Record<string, unknown> | null;
  if (!rewards || r?.ok !== true || typeof r.customerName !== "string" || !r.customerName.trim() ||
      !isModel(r.campaignModel) || typeof r.stampGoal !== "number" || !Number.isInteger(r.stampGoal) ||
      r.stampGoal < 1 || r.stampGoal > 30 || typeof r.balance !== "number" || !Number.isSafeInteger(r.balance) || r.balance < 0 ||
      typeof r.expiresAt !== "string" || !Number.isFinite(Date.parse(r.expiresAt))) return null;
  return { customerName: r.customerName, campaignModel: r.campaignModel, stampGoal: r.stampGoal,
    balance: r.balance, expiresAt: r.expiresAt, ...rewards };
}
export type LoyaltyCashierCustomer = NonNullable<ReturnType<typeof parseCashierCustomer>>;
