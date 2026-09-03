/**
 * A glyph for a support category tile.
 *
 * ## Why this is a client-side map at all
 *
 * The taxonomy is server-driven — `GET /api/support/categories` returns `{ id, label }`
 * and a new category can ship without an app release, which is the whole point. But the
 * payload carries no icon, and the tiles were text-only: eight grey rectangles of wrapped
 * words, which is slower to scan than eight distinct shapes.
 *
 * So the icon is derived here, and the derivation MUST tolerate a category this build has
 * never seen. Every unknown id falls back to a neutral glyph rather than rendering an
 * empty box or crashing on a missing key — a server-driven list that breaks the client
 * when it grows is not server-driven.
 *
 * ## Why the id AND the label are consulted
 *
 * The id is the stable contract and is checked first. The label is checked second because
 * ids are not guaranteed to be descriptive: a category could be `cat_7` with the label
 * "Cards & payments", and matching the words gets the right icon where the id cannot.
 * Both are matched on a normalised, punctuation-free form so "Verification (KYC)",
 * "verification-kyc" and "KYC" all land together.
 */

import type { Feather } from '@expo/vector-icons';

type Glyph = keyof typeof Feather.glyphMap;

/**
 * Keyword → glyph, in priority order.
 *
 * Ordered deliberately, because labels overlap. "Card transaction failed" contains both
 * "card" and "transaction"; card is the more specific noun and comes first. The list is
 * scanned top to bottom and the first hit wins, so adding a broad term near the top would
 * shadow everything under it.
 */
const CATEGORY_KEYWORDS: ReadonlyArray<readonly [readonly string[], Glyph]> = [
  // Identity first — "verification" is unambiguous and the highest-traffic category.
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

/**
 * The compiled table, with plurals handled once rather than per keyword.
 *
 * `s?` before the closing boundary is load-bearing and was a real bug: written as
 * `\bcard\b` the pattern does NOT match "Cards", because the boundary after "card"
 * requires a non-word character and "s" is one. Every real category label is plural —
 * "Cards & payments", "Transfers", "Bills" — so the id-only forms matched and the
 * human-written labels silently all fell through to the fallback glyph.
 */
const CATEGORY_ICONS: ReadonlyArray<readonly [RegExp, Glyph]> = CATEGORY_KEYWORDS.map(
  ([words, glyph]) => [new RegExp(`\\b(?:${words.join('|')})s?\\b`), glyph] as const,
);

/** The glyph for a category this build has never heard of. Neutral, never empty. */
export const FALLBACK_CATEGORY_ICON: Glyph = 'help-circle';

/**
 * Normalise for matching: lowercase, punctuation to spaces, collapse runs.
 *
 * Spaces rather than nothing, so `\b` word boundaries still work — stripping separators
 * entirely would turn "add money" into "addmoney" and stop `\bmoney\b` matching. The
 * keyword table therefore carries the joined forms ("addmoney", "virtualcard") for the
 * cases where the source really is one word.
 */
const normalise = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Pick a glyph for a category.
 *
 * Total by construction: an unknown, empty, null or undefined category yields
 * `FALLBACK_CATEGORY_ICON` rather than throwing or returning `undefined`, because the
 * value goes straight into a `<Feather name={…}>` that renders nothing for a bad key.
 */
export function categoryIcon(id: string | null | undefined, label?: string | null): Glyph {
  // The id is the stable contract, so it is asked first; the label is the fallback for
  // ids that carry no meaning ("cat_7").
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
