/**
 * Searching the support taxonomy.
 *
 * The point of the search is that a customer types what happened in their own words and gets the
 * exact issue, so the case arrives classified instead of as "Something else". That only works if
 * the ranking is right, and ranking is the kind of thing that looks fine in a demo and fails on
 * the query somebody actually types.
 *
 * The fixture below is the REAL taxonomy from api-server/src/support/taxonomy.ts, copied rather
 * than approximated — a search tested against invented categories tells you nothing about the
 * one that ships. A test at the bottom asserts the copy has not drifted.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  flattenTopics,
  scoreTopic,
  searchTopics,
  topicIcon,
  TOPIC_ICONS,
  FALLBACK_TOPIC_ICON,
  MAX_TOPIC_RESULTS,
  MIN_QUERY_LENGTH,
} from '../supportTopics';
import type { SupportCategory } from '../supportLogic';

const CATEGORIES: SupportCategory[] = [
  {
    id: 'transfer',
    label: 'Transfer',
    hint: 'Money you sent to a bank account or another PulsePay user.',
    issues: [
      { id: 'money_not_received', label: 'Recipient did not receive the money', sensitive: true },
      { id: 'transaction_failed', label: 'Transfer failed but I was debited', sensitive: true },
      { id: 'transaction_reversed', label: 'Transfer was reversed', sensitive: true },
      { id: 'wrong_amount', label: 'Wrong amount was sent', sensitive: true },
      { id: 'wrong_recipient', label: 'Sent to the wrong recipient', sensitive: true },
      { id: 'delayed', label: 'Transfer is taking too long' },
      { id: 'other', label: 'Something else' },
    ],
  },
  {
    id: 'payment',
    label: 'Payment',
    hint: 'Airtime, data, electricity, cable TV and other bill payments.',
    issues: [
      { id: 'not_delivered', label: 'Payment succeeded but the value was not delivered', sensitive: true },
      { id: 'transaction_failed', label: 'Payment failed but I was debited', sensitive: true },
      { id: 'wrong_amount', label: 'Wrong amount was charged', sensitive: true },
      { id: 'token_missing', label: 'Electricity token not received' },
      { id: 'other', label: 'Something else' },
    ],
  },
  {
    id: 'card',
    label: 'Card',
    hint: 'Your PulsePay virtual card.',
    issues: [
      { id: 'card_declined', label: 'Card was declined', sensitive: true },
      { id: 'unauthorised_charge', label: 'Charge I did not authorise', sensitive: true },
      { id: 'card_funding', label: 'Problem funding the card', sensitive: true },
      { id: 'card_creation', label: 'Cannot create a card' },
      { id: 'card_frozen', label: 'Card is frozen or blocked' },
      { id: 'other', label: 'Something else' },
    ],
  },
  {
    id: 'security',
    label: 'Security',
    hint: 'Suspicious activity, PIN and password.',
    issues: [
      { id: 'fraud', label: 'I think my account has been compromised', sensitive: true },
      { id: 'unauthorised_transaction', label: 'A transaction I did not make', sensitive: true },
      { id: 'pin_locked', label: 'My transaction PIN is locked', sensitive: true },
      { id: 'password_reset', label: 'I cannot reset my password' },
      { id: 'other', label: 'Something else' },
    ],
  },
];

const labels = (topics: ReturnType<typeof searchTopics>) => topics.map((t) => t.issueLabel);

describe('flattening', () => {
  it('produces one row per issue, keeping its category', () => {
    const flat = flattenTopics(CATEGORIES);
    expect(flat).toHaveLength(7 + 5 + 6 + 5);
    expect(flat[0]).toEqual({
      categoryId: 'transfer',
      categoryLabel: 'Transfer',
      issueId: 'money_not_received',
      issueLabel: 'Recipient did not receive the money',
      sensitive: true,
    });
  });

  it('carries the sensitive flag through, since the screen has to say so up front', () => {
    const flat = flattenTopics(CATEGORIES);
    expect(flat.find((t) => t.issueId === 'delayed')!.sensitive).toBe(false);
    expect(flat.find((t) => t.issueId === 'fraud')!.sensitive).toBe(true);
  });

  it('survives a category the server sent with no issues', () => {
    // The taxonomy is served from the server precisely so it can change without a release here.
    expect(flattenTopics([{ id: 'new', label: 'New', issues: [] } as any])).toEqual([]);
    expect(flattenTopics([{ id: 'new', label: 'New' } as any])).toEqual([]);
  });
});

describe('the query a customer actually types', () => {
  it('"debited" finds the two debit issues and nothing else', () => {
    /*
     * The motivating case. "I was debited" is how a Nigerian customer describes a failed
     * payment, and it appears in exactly two issue labels. Substring matching would also have
     * to be told that "debited" contains "debit".
     */
    const found = labels(searchTopics(CATEGORIES, 'debited'));
    expect(found).toEqual([
      'Transfer failed but I was debited',
      'Payment failed but I was debited',
    ]);
  });

  it('a prefix works, because people stop typing when they have enough', () => {
    expect(labels(searchTopics(CATEGORIES, 'debit'))).toEqual([
      'Transfer failed but I was debited',
      'Payment failed but I was debited',
    ]);
  });

  it('"pin" ranks the PIN issue first, not merely something starting with those letters', () => {
    // A whole-word hit beats a prefix hit. Without that rule this is a lottery.
    expect(labels(searchTopics(CATEGORIES, 'pin'))[0]).toBe('My transaction PIN is locked');
  });

  it('is case- and punctuation-insensitive', () => {
    expect(labels(searchTopics(CATEGORIES, 'DEBITED'))).toEqual(labels(searchTopics(CATEGORIES, 'debited')));
    expect(labels(searchTopics(CATEGORIES, '  debited!  '))).toEqual(labels(searchTopics(CATEGORIES, 'debited')));
  });

  it('ranks an issue-label match above a category-label one', () => {
    /*
     * "card" is the Card category AND appears in several of its issue labels. The issue is what
     * the customer is about to tap, so it comes first.
     */
    const found = labels(searchTopics(CATEGORIES, 'card'));
    expect(found[0]).toBe('Card was declined');
    // "Charge I did not authorise" matches only via its category, so it must not lead.
    expect(found.indexOf('Charge I did not authorise')).toBeGreaterThan(0);
  });

  it('treats every term as required, so two words narrow rather than widen', () => {
    /*
     * The OR-vs-AND decision. As an OR, "wrong recipient" would return everything about
     * recipients plus everything about wrongness — longer and less relevant than either word
     * alone, which is the opposite of what typing more should do.
     */
    const both = labels(searchTopics(CATEGORIES, 'wrong recipient'));
    expect(both).toEqual(['Sent to the wrong recipient']);
    expect(both.length).toBeLessThan(labels(searchTopics(CATEGORIES, 'wrong')).length);
  });

  it('returns nothing when one term matches nothing at all', () => {
    expect(searchTopics(CATEGORIES, 'wrong zzzzz')).toEqual([]);
  });

  it('does not match a fragment buried inside an unrelated word', () => {
    // Substring matching's failure mode: "harge" inside "Charge", "eceive" inside "receive".
    expect(searchTopics(CATEGORIES, 'harge')).toEqual([]);
    expect(searchTopics(CATEGORIES, 'eceive')).toEqual([]);
  });

  it('finds an issue by its category when the words are not in the issue label', () => {
    // "security" appears in no issue label, but a customer typing it means the Security topics.
    const found = searchTopics(CATEGORIES, 'security');
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((t) => t.categoryId === 'security')).toBe(true);
  });
});

describe('the search stays out of the way until it is useful', () => {
  it('a single character returns nothing, rather than most of the taxonomy', () => {
    expect(searchTopics(CATEGORIES, 'c')).toEqual([]);
    expect(MIN_QUERY_LENGTH).toBe(2);
  });

  it('an empty or whitespace query returns nothing, so the topic grid shows instead', () => {
    expect(searchTopics(CATEGORIES, '')).toEqual([]);
    expect(searchTopics(CATEGORIES, '   ')).toEqual([]);
  });

  it('caps results, because thirty rows has not narrowed anything', () => {
    const many = searchTopics(CATEGORIES, 'a', 100);
    expect(many.length).toBeLessThanOrEqual(100);
    expect(searchTopics(CATEGORIES, 'card').length).toBeLessThanOrEqual(MAX_TOPIC_RESULTS);
    expect(MAX_TOPIC_RESULTS).toBe(8);
  });
});

describe('ties break by taxonomy order, not by engine luck', () => {
  it('two equally-scoring issues keep the order the server published', () => {
    /*
     * `Array.prototype.sort` stability is specified now, but the comparator relies on it only
     * where that is deliberate. Transfer's debit issue is published before Payment's, and both
     * score identically for "debited".
     */
    const found = searchTopics(CATEGORIES, 'debited');
    expect(found.map((t) => t.categoryId)).toEqual(['transfer', 'payment']);
  });
});

describe('scoring is 0 for a non-match, because the caller filters on that', () => {
  const topic = flattenTopics(CATEGORIES)[0]!;

  it('scores 0 for an empty query', () => {
    expect(scoreTopic(topic, '')).toBe(0);
    expect(scoreTopic(topic, '   ')).toBe(0);
  });

  it('scores above 0 for a real hit', () => {
    expect(scoreTopic(topic, 'recipient')).toBeGreaterThan(0);
  });
});

describe('icons', () => {
  it('every real category has one', () => {
    for (const c of CATEGORIES) {
      expect(TOPIC_ICONS[c.id], `no icon for ${c.id}`).toBeTruthy();
    }
  });

  it('an unknown category gets the fallback rather than a blank or a crash', () => {
    // The taxonomy's own docblock says a category can be added server-side without a release
    // here, so this is a real path and not defensive noise.
    expect(topicIcon('a-category-added-later')).toBe(FALLBACK_TOPIC_ICON);
  });
});

describe('the fixture is the real taxonomy', () => {
  const TAXONOMY = fs.readFileSync(
    path.join(process.cwd(), '../api-server/src/support/taxonomy.ts'),
    'utf8',
  );

  it('every category and issue label used above still exists on the server', () => {
    /*
     * A search tested against invented content tells you nothing about the search that ships.
     * If somebody rewords an issue label, this fails and the fixture gets updated — which is
     * the point, because the ranking assertions above are about those exact words.
     */
    for (const category of CATEGORIES) {
      expect(TAXONOMY, `category ${category.id}`).toContain(`label: "${category.label}"`);
      for (const issue of category.issues) {
        expect(TAXONOMY, `issue ${issue.id}`).toContain(`label: "${issue.label}"`);
      }
    }
  });

  it('has an icon for every category the server publishes, not just the ones tested here', () => {
    const ids = [...TAXONOMY.matchAll(/^\s{4}id: "([a-z_]+)",$/gm)].map((m) => m[1]!);
    expect(ids.length).toBeGreaterThanOrEqual(9);
    for (const id of ids) {
      expect(TOPIC_ICONS[id], `taxonomy category "${id}" has no icon`).toBeTruthy();
    }
  });
});
