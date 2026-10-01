/**
 * Referral rewards: what the programme pays, and how it is described to the customer.
 *
 * Shared because these sentences state money amounts and conditions. A customer told "₦500 each" on
 * one platform and something else on the other has been given two different offers.
 */

/** Used only when the server omits the figures. The server's values always win. */
export const FALLBACK_REWARD_NGN = 500;
export const FALLBACK_FUNDING_THRESHOLD_NGN = 1000;

/**
 * The public sign-up page a referral link points at.
 *
 * Matches what the server itself sends as `shareLink`. Mobile used to fall back to the API base URL,
 * which is the production site only by coincidence — on a staging or development build it handed
 * customers a link to an API host instead of a sign-up page.
 */
export const PUBLIC_SIGNUP_URL = "https://pulsepay.com.ng/signup";

export interface ReferralStats {
  pending?: number | null;
  earned?: number | null;
  paid?: number | null;
  rejected?: number | null;
  legacySettled?: number | null;
  earnedNgn?: number | null;
  paidNgn?: number | null;
}

export interface ReferralInfo {
  referralCode?: string | null;
  freeTransferTokens?: number | null;
  rewardPerSideNgn?: number | null;
  fundingThresholdNgn?: number | null;
  stats?: ReferralStats | null;
  shareLink?: string | null;
  programmeEnabled?: boolean | null;
}

export interface ReferralDisplay {
  code: string;
  hasCode: boolean;
  rewardPerSideNgn: number;
  fundingThresholdNgn: number;
  pending: number;
  earned: number;
  paid: number;
  rejected: number;
  earnedNgn: number;
  paidNgn: number;
  totalRewardNgn: number;
  programmeEnabled: boolean;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

const amountOr = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;

export function referralDisplay(info: ReferralInfo | undefined | null): ReferralDisplay {
  const code = (info?.referralCode ?? "").trim();
  const earnedNgn = num(info?.stats?.earnedNgn);
  const paidNgn = num(info?.stats?.paidNgn);
  return {
    code,
    hasCode: code.length > 0,
    rewardPerSideNgn: amountOr(info?.rewardPerSideNgn, FALLBACK_REWARD_NGN),
    fundingThresholdNgn: amountOr(info?.fundingThresholdNgn, FALLBACK_FUNDING_THRESHOLD_NGN),
    pending: num(info?.stats?.pending),
    earned: num(info?.stats?.earned),
    paid: num(info?.stats?.paid),
    rejected: num(info?.stats?.rejected),
    earnedNgn,
    paidNgn,
    totalRewardNgn: earnedNgn + paidNgn,
    programmeEnabled: info?.programmeEnabled !== false,
  };
}

/** `₦500` for whole naira, `₦1,500.50` only when there are kobo to show. */
export function formatNgn(amount: number): string {
  const value = Number.isFinite(amount) ? amount : 0;
  const hasKobo = Math.round(value * 100) % 100 !== 0;
  return `₦${value.toLocaleString("en-NG", {
    minimumFractionDigits: hasKobo ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

export function referralShareLink(info: ReferralInfo | undefined | null, code: string): string {
  const provided = (info?.shareLink ?? "").trim();
  if (provided) return provided;
  return `${PUBLIC_SIGNUP_URL}?ref=${encodeURIComponent(code)}`;
}

export function referralShareMessage(code: string, link: string, rewardNgn: number): string {
  return (
    `Join me on PulsePay — Nigeria's modern digital wallet! Sign up with my referral code ${code} ` +
    `and we BOTH get ${formatNgn(rewardNgn)}: ${link}`
  );
}

export function rewardHeadline(rewardNgn: number): string {
  return `${formatNgn(rewardNgn)} for you, ${formatNgn(rewardNgn)} for your friend`;
}

export function qualifyingCriteria(fundingThresholdNgn: number): string {
  return `They verify their BVN and fund their wallet with at least ${formatNgn(fundingThresholdNgn)}`;
}

export function paidTotalLabel(paidNgn: number): string {
  if (paidNgn <= 0) return "No rewards paid yet";
  return `${formatNgn(paidNgn)} paid to your wallet`;
}

export function reviewNotice(display: Pick<ReferralDisplay, "earned" | "earnedNgn">): string | null {
  if (display.earned <= 0) return null;
  const rewardText = display.earnedNgn > 0 ? ` (${formatNgn(display.earnedNgn)})` : "";
  const plural = display.earned === 1 ? "reward" : "rewards";
  return (
    `${display.earned} ${plural}${rewardText} qualified and awaiting review. ` +
    `Payouts are checked before crediting, so this is on its way — not declined.`
  );
}

export function howItWorksSteps(rewardNgn: number, fundingThresholdNgn: number): string[] {
  return [
    "Share your referral code with a friend",
    `They sign up with your code, verify their BVN and fund ${formatNgn(fundingThresholdNgn)}`,
    `You each get ${formatNgn(rewardNgn)} paid into your PulsePay wallet once the reward is approved`,
  ];
}

export function payoutExplainer(rewardNgn: number, fundingThresholdNgn: number): string {
  return (
    `${formatNgn(rewardNgn)} goes to you and ${formatNgn(rewardNgn)} to your friend once they verify ` +
    `their BVN and fund at least ${formatNgn(fundingThresholdNgn)}. Rewards are reviewed before they are ` +
    `credited, so there can be a short wait between qualifying and the money landing in your wallet.`
  );
}
