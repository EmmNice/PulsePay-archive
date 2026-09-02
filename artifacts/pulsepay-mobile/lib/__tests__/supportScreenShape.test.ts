/**
 * The help screen leads with help.
 *
 * Reported as "look at how Opay does contact support, I need something almost as clean as that".
 * The concrete problems were structural rather than stylistic, and structure is what a source
 * assertion can actually hold:
 *
 *   - the screen opened with "Chat with support" and "Report an issue", so every question became
 *     a case, and the real content of the screen was a ticket inbox;
 *   - the taxonomy the server publishes — nine categories, ~45 specific issues — was used only
 *     to fill two dropdowns AFTER the customer had committed to opening a case;
 *   - "Email us" was rendered as the FlatList footer, so it sat after the cases and moved down
 *     the screen as a customer accumulated them. The one affordance on a support screen that
 *     should never move.
 *
 * These are assertions about arrangement, not appearance. They cannot tell you the screen looks
 * good; they can tell you it has not quietly reverted to a ticket list with a compose button.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const SCREEN = read('app/support/index.tsx');
const CREATE = read('app/support/create.tsx');

/** Comments quote the old arrangement, so negative assertions must ignore them. */
const codeOnly = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const SCREEN_CODE = codeOnly(SCREEN);

describe('search comes first', () => {
  it('renders a search box', () => {
    expect(SCREEN_CODE).toContain('testID="support-search"');
    expect(SCREEN_CODE).toContain('searchTopics(');
  });

  it('the search box appears before the topic grid and before the cases', () => {
    /*
     * Order in the source is order on the screen here, because it is all one
     * `ListHeaderComponent`. If the grid drifts above the search box the screen becomes a menu
     * again, which is the thing being fixed.
     */
    const search = SCREEN_CODE.indexOf('testID="support-search"');
    const grid = SCREEN_CODE.indexOf('support-topic-');
    const cases = SCREEN_CODE.indexOf('My cases');
    expect(search).toBeGreaterThan(-1);
    expect(search).toBeLessThan(grid);
    expect(grid).toBeLessThan(cases);
  });

  it('suppresses the case list while searching', () => {
    // Two unrelated lists under one search box, with no way to tell which it filtered.
    expect(SCREEN_CODE).toContain('searching ? [] :');
  });

  it('offers a way to report something the search does not cover', () => {
    // A search box that dead-ends is worse than no search box.
    expect(SCREEN_CODE).toContain('testID="support-report-anyway"');
    expect(SCREEN_CODE).toContain('No topic matches that');
  });
});

describe('a topic goes straight to a classified case', () => {
  it('a tile passes its category', () => {
    expect(SCREEN_CODE).toContain('openReport(c.id)');
  });

  it('a search result passes the category AND the specific issue', () => {
    /*
     * The whole point: tapping "Transfer failed but I was debited" should land the customer on
     * the description field with both already chosen, so the case arrives classified instead of
     * as whatever category happened to be first in the list.
     */
    expect(SCREEN_CODE).toContain('openReport(topic.categoryId, topic.issueId)');
  });

  it('the report form honours both parameters', () => {
    const create = codeOnly(CREATE);
    expect(create).toContain('category: presetCategory');
    expect(create).toContain('issue: presetIssue');
    expect(create).toContain('useState(presetIssue');
  });

  it('an explicit topic choice beats the transaction guess', () => {
    // 'transfer' is only what a transaction complaint usually is; the customer's tap is a fact.
    expect(codeOnly(CREATE)).toMatch(/presetCategory \|\| \(hasTransaction \? 'transfer' : ''\)/);
  });

  it('says up front when an issue goes to a person', () => {
    // `sensitive` routes the case to a human. Somebody reporting fraud should know that before
    // they type it out, not discover it afterwards.
    expect(SCREEN_CODE).toContain('topic.sensitive');
    expect(SCREEN_CODE).toContain('a person will handle this');
  });
});

describe('the ways to reach a person do not move', () => {
  it('chat and email are rendered in the header, not as the list footer', () => {
    /*
     * As `ListFooterComponent` they were rendered after the cases, so "Email us" was in a
     * different place depending on how many open cases the customer had.
     */
    expect(SCREEN_CODE).toContain('testID="support-chat-row"');
    expect(SCREEN_CODE).toContain('testID="support-email-row"');
    expect(SCREEN_CODE).not.toContain('ListFooterComponent');
  });

  it('both sit above the cases section', () => {
    const contact = SCREEN_CODE.indexOf('testID="support-chat-row"');
    const cases = SCREEN_CODE.indexOf('My cases');
    expect(contact).toBeLessThan(cases);
  });

  it('keeps the real support address', () => {
    expect(SCREEN_CODE).toContain('support@pulsepay.com.ng');
  });
});

describe('an open case is surfaced without hunting for it', () => {
  it('shows a banner when something is in progress', () => {
    expect(SCREEN_CODE).toContain('testID="support-open-banner"');
    expect(SCREEN_CODE).toContain('cases in progress');
  });

  it('the banner opens that case directly', () => {
    expect(SCREEN_CODE).toContain("reference: open[0]!.reference");
  });
});

describe('what the screen no longer does', () => {
  it('does not lead with a paragraph about how to report a transaction', () => {
    // Three lines of instructions on the busiest support surface.
    expect(SCREEN_CODE).not.toContain('Something gone wrong?');
    expect(SCREEN_CODE).not.toContain('Report a problem');
  });

  it('keeps the engine credit, exactly where the brand rule puts it', () => {
    /*
     * An earlier version of this test asserted the opposite — that "PulseAssist" was absent —
     * on the grounds that the vendor name was noise. That was wrong, and
     * pulsepay-web/src/__tests__/support-brand.test.ts caught it: the rule is that PulsePay
     * Support is the product and the engine is credited ONCE per surface, with that test
     * explicitly guarding the credit because "no PulseAssist anywhere" is trivially satisfied
     * by deleting it.
     *
     * So this asserts the arrangement rather than the absence: the credit is the subtitle, and
     * the name appears nowhere else in the copy.
     */
    expect(SCREEN_CODE).toContain('title="PulsePay Support"');
    expect(SCREEN_CODE).toContain('subtitle="Powered by PulseAssist"');
    const mentions = SCREEN_CODE.match(/PulseAssist/g) ?? [];
    expect(mentions).toHaveLength(1);
  });

  it('does not repeat the screen title as a heading in the body', () => {
    // "PulsePay Support" in the header and "How can we help?" directly beneath it was the same
    // sentence twice, which is the kind of thing that makes a screen feel unedited.
    expect(SCREEN_CODE).not.toContain('How can we help?');
  });

  it('keeps the polling that made "Under review" show up', () => {
    // Fixed earlier in this round; a rewrite of this screen is exactly where it would be lost.
    expect(SCREEN_CODE).toContain('refetchInterval: 20_000');
    expect(SCREEN_CODE).toContain('useFocusEffect');
  });

  it('keeps pull-to-refresh', () => {
    expect(SCREEN_CODE).toContain('onRefresh={refetch}');
  });
});
