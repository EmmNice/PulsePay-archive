/**
 * Referral (Refer & Earn) presentation logic — pure, no React Native imports.
 *
 * Mirrors the web ReferralCard: the code, the free-transfer-token balance, and
 * the completed / pending reward counts all come from GET /api/user/referral.
 * The mobile screen used to read only `user.referralCode` from context and could
 * not show tokens or stats at all — this is what closes that gap.
 */

export interface ReferralInfo {
  referralCode?: string | null;
  freeTransferTokens?: number | null;
  stats?: {
    pending?: number | null;
    completed?: number | null;
    totalTokensEarned?: number | null;
  } | null;
  /** Server-supplied deep link; a fallback is derived when absent. */
  shareLink?: string | null;
}

export interface ReferralDisplay {
  code: string;
  tokens: number;
  completed: number;
  pending: number;
  totalTokensEarned: number;
  hasCode: boolean;
}

/** Normalise the raw endpoint payload into safe display values. */
export function referralDisplay(info: ReferralInfo | undefined | null): ReferralDisplay {
  const code = (info?.referralCode ?? '').trim();
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    code,
    tokens: num(info?.freeTransferTokens),
    completed: num(info?.stats?.completed),
    pending: num(info?.stats?.pending),
    totalTokensEarned: num(info?.stats?.totalTokensEarned),
    hasCode: code.length > 0,
  };
}

/** The share link: the server's `shareLink`, else a derived signup URL. */
export function referralShareLink(info: ReferralInfo | undefined | null, code: string): string {
  const provided = (info?.shareLink ?? '').trim();
  if (provided) return provided;
  return `https://pulsepay.com.ng/signup?ref=${encodeURIComponent(code)}`;
}

/** The message body used by the native share sheet. */
export function referralShareMessage(code: string, link: string): string {
  return `Join me on PulsePay — Nigeria's modern digital wallet! Sign up with my referral code ${code}: ${link}`;
}

/** "3 tokens" / "1 token" / "No tokens yet". */
export function tokensLabel(tokens: number): string {
  if (tokens <= 0) return 'No tokens yet';
  return `${tokens} token${tokens === 1 ? '' : 's'}`;
}

/** "2 rewards earned" / "1 reward earned" / "No rewards yet". */
export function rewardsEarnedLabel(completed: number): string {
  if (completed <= 0) return 'No rewards yet';
  return `${completed} reward${completed === 1 ? '' : 's'} earned`;
}
