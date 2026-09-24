import type { Feather } from '@expo/vector-icons';

type Glyph = keyof typeof Feather.glyphMap;

const CATEGORY_KEYWORDS: ReadonlyArray<readonly [readonly string[], Glyph]> = [
  [['kyc', 'verification', 'verify', 'identity', 'bvn', 'nin', 'document'], 'shield'],
  [['card', 'atm', 'debit', 'virtualcard'], 'credit-card'],
  [['transfer', 'send', 'recipient', 'beneficiary', 'nuban'], 'send'],
  [['transaction', 'payment', 'charge', 'reversal', 'refund'], 'repeat'],
  [['wallet', 'balance', 'fund', 'funding', 'deposit', 'topup', 'addmoney'], 'briefcase'],
  [['bill', 'airtime', 'data', 'electricity', 'cable', 'utility'], 'zap'],
  [['login', 'password', 'pin', 'security', 'fraud', 'blocked', 'locked', 'suspicious'], 'lock'],
  [['loan', 'credit', 'borrow', 'repayment'], 'trending-up'],
  [['vault', 'save', 'saving', 'goal', 'target'], 'target'],
  [['referral', 'invite', 'reward', 'bonus', 'cashback'], 'gift'],
  [['business', 'merchant', 'corporate', 'company'], 'briefcase'],
  [['account', 'profile', 'personal', 'detail', 'name', 'phone', 'email', 'address'], 'user'],
  [['app', 'bug', 'crash', 'slow', 'technical', 'error', 'glitch'], 'alert-triangle'],
  [['statement', 'receipt', 'history', 'record', 'export'], 'file-text'],
  [['limit', 'tier', 'upgrade'], 'bar-chart-2'],
  [['complaint', 'feedback', 'suggestion', 'other', 'general', 'enquiry', 'question'], 'message-square'],
];

const CATEGORY_ICONS: ReadonlyArray<readonly [RegExp, Glyph]> = CATEGORY_KEYWORDS.map(
  ([words, glyph]) => [new RegExp(`\\b(?:${words.join('|')})s?\\b`), glyph] as const,
);

export const FALLBACK_CATEGORY_ICON: Glyph = 'help-circle';

const normalise = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

export function categoryIcon(id: string | null | undefined, label?: string | null): Glyph {
  for (const source of [id, label]) {
    if (!source) continue;
    const text = ` ${normalise(source)} `;
    if (!text.trim()) continue;
    for (const [pattern, glyph] of CATEGORY_ICONS) {
      if (pattern.test(text)) return glyph;
    }
  }
  return FALLBACK_CATEGORY_ICON;
}
