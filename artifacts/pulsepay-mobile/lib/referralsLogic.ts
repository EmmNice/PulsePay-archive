/**
 * Referral (Refer & Earn) presentation logic — pure, no React Native imports.
 *
 * Kept deliberately in step with `pulsepay-web/src/lib/referralsLogic.ts`: the two
 * clients must not tell a customer different things about the same money.
 *
 * ## What the reward actually is
 *
 * ₦500 CASH to the referrer AND ₦500 CASH to the referee, credited to their
 * PulsePay wallets. It used to be three free-transfer tokens to the referrer
 * only, which is what the old copy on this screen promised — so anything still
 * saying "free transfers" is wrong, not merely stale. `freeTransferTokens` is
 * still a real balance used by the transfer flow; it is simply no longer what a
 * referral pays.
 *
 * ## Why `earned` needs its own wording
 *
 * Payout is a two-step process on the server: a referral becomes `earned` when
 * the friend qualifies, and `paid` when an operator (or the auto-payout control)
 * releases the money. A customer sitting in `earned` has NOT failed and must not
 * be shown a message that reads like a failure — hence `reviewNotice`.
 */

/*
 * Relative, not `@/lib/apiBase`. This package's Vitest setup has no path-alias resolution,
 * so a `@/` import here makes the whole module unloadable in a test.
 */
import { API_BASE } from './apiBase';

/** Fallbacks used only when the API has not supplied the server-side figures. */
export const FALLBACK_REWARD_NGN = 500;
export const FALLBACK_FUNDING_THRESHOLD_NGN = 1000;

export interface ReferralStats {
  pending?: number | null;
  earned?: number | null;
  paid?: number | null;
  rejected?: number | null;
  legacySettled?: number | null;
  /** Naira qualified but not yet credited. */
  earnedNgn?: number | null;
  /** Naira actually credited. */
  paidNgn?: number | null;
}

export interface ReferralInfo {
  referralCode?: string | null;
  /** Legacy free-transfer tokens. Still a real balance, no longer a referral reward. */
  freeTransferTokens?: number | null;
  /** Reward per side, in naira, as configured on the server. */
  rewardPerSideNgn?: number | null;
  /** What the friend must fund before either side qualifies. */
  fundingThresholdNgn?: number | null;
  stats?: ReferralStats | null;
  /** Server-supplied deep link; a fallback is derived when absent. */
  shareLink?: string | null;
  /**
   * Whether the referral programme is running at all.
   *
   * Absent on a server that predates the operator switch, which is why the display
   * helper treats undefined as ON: an older API must not make the app claim the
   * promotion is paused.
   */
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
  /** Everything qualified so far, credited or not. */
  totalRewardNgn: number;
  /** False only when the server has explicitly said the programme is switched off. */
  programmeEnabled: boolean;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** Positive number, or the supplied fallback — used for server-configured amounts. */
const amountOr = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;

/** Normalise the raw endpoint payload into safe display values. */
export function referralDisplay(info: ReferralInfo | undefined | null): ReferralDisplay {
  const code = (info?.referralCode ?? '').trim();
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
    // Undefined means "an older server that does not report this", not "off".
    programmeEnabled: info?.programmeEnabled !== false,
  };
}

/** "₦500", "₦1,250.50" — naira with kobo only when there are kobo. */
export function formatNgn(amount: number): string {
  const value = Number.isFinite(amount) ? amount : 0;
  const hasKobo = Math.round(value * 100) % 100 !== 0;
  return `₦${value.toLocaleString('en-NG', {
    minimumFractionDigits: hasKobo ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * The share link: the server's `shareLink`, else one derived from the configured host.
 *
 * The fallback used to name `https://pulsepay.com.ng` literally, so a staging build pointed
 * at a staging backend still handed customers production signup links. `API_BASE` already
 * honours `EXPO_PUBLIC_API_URL`; deriving from it means there is one answer to "which
 * deployment is this" rather than two that can disagree.
 *
 * Imported from `lib/apiBase.ts` specifically because that module has no react-native
 * imports and so keeps this one unit-testable — see the note in that file.
 */
export function referralShareLink(info: ReferralInfo | undefined | null, code: string): string {
  const provided = (info?.shareLink ?? '').trim();
  if (provided) return provided;
  const base = API_BASE.replace(/\/$/, '');
  return `${base}/signup?ref=${encodeURIComponent(code)}`;
}

/** The message body used by the native share sheet. */
export function referralShareMessage(code: string, link: string, rewardNgn: number): string {
  return (
    `Join me on PulsePay — Nigeria's modern digital wallet! Sign up with my referral code ${code} ` +
    `and we BOTH get ${formatNgn(rewardNgn)}: ${link}`
  );
}

/** "₦500 for you, ₦500 for your friend" — the headline promise. */
export function rewardHeadline(rewardNgn: number): string {
  return `${formatNgn(rewardNgn)} for you, ${formatNgn(rewardNgn)} for your friend`;
}

/** What the friend has to do, stated plainly. */
export function qualifyingCriteria(fundingThresholdNgn: number): string {
  return `They verify their BVN and fund their wallet with at least ${formatNgn(fundingThresholdNgn)}`;
}

/** "₦1,000 paid to your wallet" / "No rewards paid yet". */
export function paidTotalLabel(paidNgn: number): string {
  if (paidNgn <= 0) return 'No rewards paid yet';
  return `${formatNgn(paidNgn)} paid to your wallet`;
}

/**
 * The reassurance for rewards sitting in `earned`.
 *
 * Returns null when there is nothing awaiting review, so the caller can omit the
 * row entirely rather than render an empty state.
 */
export function reviewNotice(display: Pick<ReferralDisplay, 'earned' | 'earnedNgn'>): string | null {
  if (display.earned <= 0) return null;
  const rewardText = display.earnedNgn > 0 ? ` (${formatNgn(display.earnedNgn)})` : '';
  const plural = display.earned === 1 ? 'reward' : 'rewards';
  return (
    `${display.earned} ${plural}${rewardText} qualified and awaiting review. ` +
    `Payouts are checked before crediting, so this is on its way — not declined.`
  );
}

/** The three "How it works" steps, phrased for the cash reward. */
export function howItWorksSteps(rewardNgn: number, fundingThresholdNgn: number): string[] {
  return [
    'Share your referral code with a friend',
    `They sign up with your code, verify their BVN and fund ${formatNgn(fundingThresholdNgn)}`,
    `You each get ${formatNgn(rewardNgn)} paid into your PulsePay wallet once the reward is approved`,
  ];
}

/** The standing explanation of when money arrives. Used on web and mobile alike. */
export function payoutExplainer(rewardNgn: number, fundingThresholdNgn: number): string {
  return (
    `${formatNgn(rewardNgn)} goes to you and ${formatNgn(rewardNgn)} to your friend once they verify ` +
    `their BVN and fund at least ${formatNgn(fundingThresholdNgn)}. Rewards are reviewed before they are ` +
    `credited, so there can be a short wait between qualifying and the money landing in your wallet.`
  );
}
