/**
 * The support centre is a centre, not a ticket inbox.
 *
 * Reported against the reference the customer supplied ("this is what I wanted"): a titled
 * support *centre* with a topic grid, the customer's own cases, a panel of common tasks under
 * tabs, and one persistent way to reach a person. An earlier pass built a search-first screen
 * instead and was rejected, so these assertions pin the arrangement the reference actually has.
 *
 * They are assertions about arrangement, not appearance. They cannot tell you the screen looks
 * like the reference; they can tell you it has not drifted back into a search box over a ticket
 * list, or lost the pieces that make it a support centre.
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

describe('the header names the centre', () => {
  it('is titled "Support center" with the 24/7 subtitle', () => {
    expect(SCREEN_CODE).toContain('title="Support center"');
    expect(SCREEN_CODE).toContain('subtitle="Here for you, 24/7"');
  });

  it('carries the account avatar top-right', () => {
    /*
     * Removed, then restored at the product owner's request — so this assertion has flipped twice
     * and the history is worth keeping rather than quietly rewriting.
     *
     * The case for removing it was that a customer who has opened Support has a problem and should
     * not be offered a route out into their profile. The case for restoring it, which won, is that
     * every other header carries one and a lone empty corner reads as unfinished.
     *
     * `Avatar` is asserted specifically: it renders the uploaded photo or a generated human
     * illustration, matching Home. An initials circle is not what was asked for.
     */
    expect(SCREEN_CODE).toContain('testID="support-avatar"');
    expect(SCREEN_CODE).toContain("router.push('/account')");
    expect(SCREEN_CODE).toContain('<Avatar');
  });
});

describe('the sections are in the reference order', () => {
  it('runs notice → topics → my feedback → help panel → live chat', () => {
    /*
     * Order in the source is order on the screen — it is one ScrollView. If the help panel
     * drifts above the topic grid, or feedback below the tasks, the screen stops matching the
     * reference the customer approved.
     */
    const banner = SCREEN_CODE.indexOf('<PromoBanner placement="support"');
    const grid = SCREEN_CODE.indexOf('support-topic-');
    const feedback = SCREEN_CODE.indexOf('My feedback');
    const help = SCREEN_CODE.indexOf('Help you may need');
    const chat = SCREEN_CODE.indexOf('testID="support-live-chat"');

    expect(banner).toBeGreaterThan(-1);
    expect(banner).toBeLessThan(grid);
    expect(grid).toBeLessThan(feedback);
    expect(feedback).toBeLessThan(help);
    expect(help).toBeLessThan(chat);
  });
});

describe('the topic grid opens a classified case', () => {
  it('renders taxonomy categories as tiles', () => {
    expect(SCREEN_CODE).toContain('support-topic-');
    expect(SCREEN_CODE).toContain('taxonomyQ');
  });

  it('a tile passes its category into the report form', () => {
    expect(SCREEN_CODE).toContain('openReport(c.id)');
  });

  it('the report form honours the preset category', () => {
    const create = codeOnly(CREATE);
    expect(create).toContain('category: presetCategory');
  });

  it('ends with a "More" tile that opens the form on no preset', () => {
    expect(SCREEN_CODE).toContain('testID="support-topic-more"');
    expect(SCREEN_CODE).toContain('openReport()');
  });
});

/**
 * "My feedback" is now ONE row on this screen and a list on its own.
 *
 * It used to be an inline preview of three cases with a More/Less toggle that expanded in place.
 * That grew the hub without bound for anyone who had raised a few things, pushing "Help you may
 * need" and the live-chat button off the bottom — and it put a list nobody came looking for in the
 * middle of a screen people open in order to DO something.
 *
 * The rows themselves were not the problem and are not gone: they moved to
 * `app/support/tickets.tsx` and are rendered by `components/SupportTicketRow.tsx`, so the reference,
 * the toned badge and the composition are all still asserted below — just against the files that own
 * them now.
 */
describe('My feedback is a single row into the full list', () => {
  it('is one tappable row, not a list of cases', () => {
    expect(SCREEN_CODE).toContain('testID="support-feedback-open-list"');
    expect(SCREEN_CODE).toContain("router.push('/support/tickets')");
  });

  it('no longer previews rows or carries a More toggle', () => {
    expect(SCREEN_CODE).not.toContain('testID="support-feedback-more"');
    expect(SCREEN_CODE).not.toContain('showAllFeedback');
    expect(SCREEN_CODE).not.toContain('FEEDBACK_PREVIEW');
  });

  it('tells the customer how many cases, and how many are still open', () => {
    /*
     * The open count is the actionable half: somebody scanning this wants to know whether anything
     * is still with us, not their lifetime total.
     */
    expect(SCREEN_CODE).toContain('open.length');
    expect(SCREEN_CODE).toContain('feedback.length');
  });

  it('keeps the empty and error states here, so the row is never a dead end', () => {
    // A row reading "0 cases" that opens an empty screen is worse than saying so in place.
    expect(SCREEN_CODE).toContain("You haven't raised anything yet");
    expect(SCREEN_CODE).toContain("Couldn't load your cases.");
  });
});

describe('the full list screen owns the case rows', () => {
  const LIST = codeOnly(read('app/support/tickets.tsx'));
  const ROW = codeOnly(read('components/SupportTicketRow.tsx'));

  it('reads the SAME cache entry as the hub, so the count and the list cannot disagree', () => {
    expect(LIST).toContain("queryKey: ['support', 'tickets']");
    expect(SCREEN_CODE).toContain("queryKey: ['support', 'tickets']");
  });

  it('groups open cases above closed ones, and labels both', () => {
    /*
     * An open case is something the customer is waiting on; a closed one is a record. "Closed"
     * arriving unannounced halfway down a list reads as the end of the list.
     */
    expect(LIST).toContain("group('Open', open)");
    expect(LIST).toContain("group('Closed', past)");
    expect(LIST.indexOf("group('Open'")).toBeLessThan(LIST.indexOf("group('Closed'"));
  });

  it('opens a case from the list', () => {
    expect(LIST).toContain("pathname: '/support/[reference]'");
    expect(LIST).toContain('<SupportTicketRow');
  });

  it('still shows the reference, which is what a customer quotes to an agent', () => {
    // Once not rendered at all: two cases about the same thing were indistinguishable.
    expect(ROW).toContain('{ticket.reference}');
  });

  it('still marks status with a colour-toned badge rather than a dot in a grey line', () => {
    expect(ROW).toContain('ticketStatusTone(ticket.status)');
    expect(ROW).toContain('support-status-');
    // Palette tokens, not fixed hexes, so it stays legible on both themes.
    expect(ROW).toMatch(/tone === 'success'/);
    expect(ROW).toMatch(/tone === 'warning'/);
  });

  it('is registered in the support stack, or the route does not exist', () => {
    const layout = read('app/support/_layout.tsx');
    expect(layout).toContain('name="tickets"');
  });
});

describe('the Help you may need panel is an FAQ under tabs', () => {
  it('renders the tabs and filters the list by the active one', () => {
    expect(SCREEN_CODE).toContain('support-help-tab-');
    expect(SCREEN_CODE).toContain('quickHelpFor(helpTab)');
  });

  it('expands an answer in place rather than navigating away', () => {
    /*
     * Reported: this should be a FAQ — tapping a question shows its answer here, not
     * jump the customer to another screen or the assistant.
     */
    expect(SCREEN_CODE).toContain('support-quick-');
    expect(SCREEN_CODE).toContain('setExpandedHelp');
    expect(SCREEN_CODE).toContain('item.answer');
    expect(SCREEN_CODE).not.toContain('quickHelpDestination');
  });
});

describe('reaching a person does not move', () => {
  it('pins Live chat to the bottom, outside the scroll view', () => {
    /*
     * As a scrolling row it would sit in a different place depending on how much was above it —
     * the one affordance on a support screen that should never move. Rendered after the
     * ScrollView closes, in an absolutely-positioned footer.
     */
    expect(SCREEN_CODE).toContain('testID="support-live-chat"');
    expect(SCREEN_CODE).toContain("router.push('/support/chat')");
    const scrollEnd = SCREEN_CODE.indexOf('</ScrollView>');
    const chat = SCREEN_CODE.indexOf('testID="support-live-chat"');
    expect(scrollEnd).toBeGreaterThan(-1);
    expect(chat).toBeGreaterThan(scrollEnd);
  });
});

describe('what the screen no longer does', () => {
  it('has no search box', () => {
    // The rejected design led with a search box over a ticket list. The reference has none.
    expect(SCREEN_CODE).not.toContain('testID="support-search"');
    expect(SCREEN_CODE).not.toContain('searchTopics(');
    expect(SCREEN_CODE).not.toContain('<TextInput');
  });

  it('is not a FlatList of tickets with a compose button on top', () => {
    expect(SCREEN_CODE).not.toContain('<FlatList');
  });
});

describe('the pieces that must survive a rewrite', () => {
  it('keeps the polling that made "Under review" show up', () => {
    expect(SCREEN_CODE).toContain('refetchInterval: 20_000');
    expect(SCREEN_CODE).toContain('useFocusEffect');
  });

  it('keeps pull-to-refresh', () => {
    /*
     * The gesture, not the identifier.
     *
     * This asserted `onRefresh={refetch}` — the query's own refetcher, wired straight to the control.
     * That is now `manual.onRefresh`, because the spinner it drove was ALSO being lit by the
     * 20-second poll: `refreshing={isRefetching}` cannot tell a customer's pull from a timer, so the
     * screen announced every poll with the one animation that means "you asked me to reload". See
     * `backgroundRefreshIsInvisible.test.ts` for the property, and `lib/useManualRefresh.ts` for why
     * the flag has to be owned by the gesture.
     *
     * What this test is for is that the gesture still EXISTS, so the assertion is about the control
     * having a handler rather than about which function it happens to be. `manual` refetches the
     * cases, the taxonomy and the notice banner together — strictly more than `refetch` did.
     */
    expect(SCREEN_CODE).toContain('RefreshControl');
    expect(SCREEN_CODE).toMatch(/onRefresh=\{manual\.onRefresh\}/);
    expect(SCREEN_CODE).toContain('useManualRefresh(refetch, taxonomyQ.refetch, bannerQ.refetch)');
  });

  it('credits the engine once, at the foot, and names the product', () => {
    /*
     * The brand rule (pulsepay-web/src/__tests__/support-brand.test.ts): PulsePay Support is
     * the product, PulseAssist is credited ONCE per surface and nowhere else in the copy.
     * Asserted here too because a rewrite is exactly where the credit gets dropped — it has
     * been, once already.
     */
    expect(SCREEN_CODE).toContain('PulsePay Support · Powered by PulseAssist');
    const mentions = SCREEN_CODE.match(/PulseAssist/g) ?? [];
    expect(mentions).toHaveLength(1);
  });
});
