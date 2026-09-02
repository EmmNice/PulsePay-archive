/**
 * Turning the support taxonomy into something a customer can search.
 *
 * ## Why this exists
 *
 * The support screen led with "Chat with support" and "Report an issue", so every question
 * became a case: a customer who wanted to know why a transfer was taking too long had the same
 * two options as one reporting fraud. The screen was a ticket list with a compose button on top.
 *
 * But the server already publishes a real taxonomy — nine categories, around forty-five
 * specific issues, each with a `sensitive` flag (`support/taxonomy.ts`). That is the content a
 * help screen should be made of, and it was only ever used to populate two dropdowns on the
 * report form after the customer had already committed to opening a case.
 *
 * So this module makes the taxonomy searchable. A customer types "debited" and gets "Transfer
 * failed but I was debited" — one tap, and the case arrives correctly classified instead of as
 * "Something else". No invented FAQ answers, because there is no knowledge base behind this
 * screen and a fabricated one would be worse than a search box.
 *
 * ## Why matching is word-prefix rather than substring
 *
 * Plain substring matching on a taxonomy this small is either useless or actively misleading.
 * "card" appears inside "discard" and would match nothing useful; worse, a substring search for
 * "not" matches "Payment succeeded but the value was not delivered" and "Recipient did not
 * receive the money" equally, so the ranking is arbitrary and the customer scrolls.
 *
 * Matching whole-word prefixes means "debit" finds "debited", "recip" finds "Recipient", and a
 * two-letter fragment in the middle of an unrelated word finds nothing. Prefix rather than exact
 * because people type as much of a word as they need and then stop.
 */

import type { SupportCategory, SupportIssue } from './supportLogic';

/**
 * A specific thing a customer can report, flattened out of the nested taxonomy.
 *
 * Flat because that is how it is searched and rendered — a result list mixing categories and
 * their issues at different depths is the shape that makes a help screen feel like a filing
 * cabinet.
 */
export interface SupportTopic {
  categoryId: string;
  categoryLabel: string;
  issueId: string;
  issueLabel: string;
  /** Routed to a human rather than the assistant. Surfaced so the UI can say so up front. */
  sensitive: boolean;
}

/** Every reportable issue, in taxonomy order. */
export function flattenTopics(categories: readonly SupportCategory[]): SupportTopic[] {
  const out: SupportTopic[] = [];
  for (const category of categories) {
    for (const issue of category.issues ?? []) {
      out.push({
        categoryId: category.id,
        categoryLabel: category.label,
        issueId: issue.id,
        issueLabel: issue.label,
        sensitive: issue.sensitive === true,
      });
    }
  }
  return out;
}

/** Lower-cased words, punctuation dropped. `"I was debited!"` → `["i","was","debited"]`. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * How well this topic answers that query. Higher is better; 0 means no match.
 *
 * Scored rather than filtered because the useful result is often not the first in taxonomy
 * order. A customer typing "card" should see the Card issues before "Charge I did not
 * authorise", even though both match.
 *
 * The weights encode three things, in order of how much they tell us:
 *   - a term matching the ISSUE beats one matching only its category, because the issue is
 *     what the customer is about to tap;
 *   - a whole-word hit beats a prefix hit, so "card" ranks "Card was declined" above
 *     "Cannot create a card"... and more importantly "pin" ranks "PIN is locked" above
 *     anything merely beginning with those letters;
 *   - every query term must match something, so "wrong card" does not return every issue
 *     that mentions a card.
 */
export function scoreTopic(topic: SupportTopic, query: string): number {
  const terms = words(query);
  if (terms.length === 0) return 0;

  const issueWords = words(topic.issueLabel);
  const categoryWords = words(topic.categoryLabel);
  let total = 0;

  for (const term of terms) {
    let best = 0;
    for (const w of issueWords) {
      if (w === term) best = Math.max(best, 10);
      else if (w.startsWith(term)) best = Math.max(best, 6);
    }
    for (const w of categoryWords) {
      if (w === term) best = Math.max(best, 5);
      else if (w.startsWith(term)) best = Math.max(best, 3);
    }
    /*
     * One unmatched term disqualifies the topic entirely. Returning partial matches would mean
     * a two-word query behaves like an OR — "wrong recipient" would list everything about
     * recipients and everything about wrongness, which is longer AND less relevant than what
     * the customer would have got by typing one word.
     */
    if (best === 0) return 0;
    total += best;
  }

  return total;
}

/**
 * How many results to show.
 *
 * A search that returns thirty rows has not narrowed anything down, and the customer is back to
 * scanning a list — which is the problem the search was added to solve.
 */
export const MAX_TOPIC_RESULTS = 8;

/** The minimum query length worth searching. One letter matches most of the taxonomy. */
export const MIN_QUERY_LENGTH = 2;

/**
 * Ranked matches for a query, best first.
 *
 * Ties are broken by taxonomy order rather than left to the sort's stability across engines:
 * two issues scoring identically should appear in the order the server published them, and
 * "whatever V8 does today" is not that.
 */
export function searchTopics(
  categories: readonly SupportCategory[],
  query: string,
  limit: number = MAX_TOPIC_RESULTS,
): SupportTopic[] {
  const trimmed = query.trim();
  if (trimmed.length < MIN_QUERY_LENGTH) return [];

  const scored = flattenTopics(categories)
    .map((topic, order) => ({ topic, order, score: scoreTopic(topic, trimmed) }))
    .filter((x) => x.score > 0);

  scored.sort((a, b) => (b.score - a.score) || (a.order - b.order));
  return scored.slice(0, limit).map((x) => x.topic);
}

/**
 * The icon for a category.
 *
 * Held here rather than on the server: the taxonomy is shared with the web app and a Feather
 * icon name is a mobile rendering detail. An unrecognised category — one added server-side
 * without a release here, which the taxonomy's docblock explicitly allows — gets a neutral icon
 * rather than a blank space or a crash.
 */
export const TOPIC_ICONS: Record<string, string> = {
  transfer: 'repeat',
  payment: 'zap',
  card: 'credit-card',
  wallet: 'dollar-sign',
  bills: 'file-text',
  account: 'user',
  kyc: 'shield',
  security: 'lock',
  other: 'help-circle',
};

export const FALLBACK_TOPIC_ICON = 'help-circle';

export function topicIcon(categoryId: string): string {
  return TOPIC_ICONS[categoryId] ?? FALLBACK_TOPIC_ICON;
}
