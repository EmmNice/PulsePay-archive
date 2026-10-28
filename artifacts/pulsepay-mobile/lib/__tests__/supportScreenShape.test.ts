import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const SCREEN = read('app/support/help.tsx');
const CREATE = read('app/support/create.tsx');

const codeOnly = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const SCREEN_CODE = codeOnly(SCREEN);

describe('the header names the centre', () => {
  it('is the FAQs screen behind Get Help', () => {
    expect(SCREEN_CODE).toContain('title="FAQs"');
    expect(SCREEN_CODE).toContain('subtitle="Answers and help topics"');
  });

  it('carries the account avatar top-right', () => {
    expect(SCREEN_CODE).toContain('testID="support-avatar"');
    expect(SCREEN_CODE).toContain("router.push('/account')");
    expect(SCREEN_CODE).toContain('<Avatar');
  });
});

describe('the sections are in the reference order', () => {
  it('runs notice → topics → my feedback → help panel → live chat', () => {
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
    expect(SCREEN_CODE).toContain('open.length');
    expect(SCREEN_CODE).toContain('feedback.length');
  });

  it('keeps the empty and error states here, so the row is never a dead end', () => {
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
    expect(LIST).toContain("group('Open', open)");
    expect(LIST).toContain("group('Closed', past)");
    expect(LIST.indexOf("group('Open'")).toBeLessThan(LIST.indexOf("group('Closed'"));
  });

  it('opens a case from the list', () => {
    expect(LIST).toContain("pathname: '/support/[reference]'");
    expect(LIST).toContain('<SupportTicketRow');
  });

  it('still shows the reference, which is what a customer quotes to an agent', () => {
    expect(ROW).toContain('{ticket.reference}');
  });

  it('still marks status with a colour-toned badge rather than a dot in a grey line', () => {
    expect(ROW).toContain('ticketStatusTone(ticket.status)');
    expect(ROW).toContain('support-status-');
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
    expect(SCREEN_CODE).toContain('support-quick-');
    expect(SCREEN_CODE).toContain('setExpandedHelp');
    expect(SCREEN_CODE).toContain('item.answer');
    expect(SCREEN_CODE).not.toContain('quickHelpDestination');
  });
});

describe('reaching a person does not move', () => {
  it('pins Live chat to the bottom, outside the scroll view', () => {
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
    expect(SCREEN_CODE).toContain('RefreshControl');
    expect(SCREEN_CODE).toMatch(/onRefresh=\{manual\.onRefresh\}/);
    expect(SCREEN_CODE).toContain('useManualRefresh(refetch, taxonomyQ.refetch, bannerQ.refetch)');
  });

  it('credits the engine once, at the foot, and names the product', () => {
    expect(SCREEN_CODE).toContain('PulsePay Support · Powered by PulseAssist');
    const mentions = SCREEN_CODE.match(/PulseAssist/g) ?? [];
    expect(mentions).toHaveLength(1);
  });
});

describe('Get Help is laid out like Kuda', () => {
  const HELP = read('app/support/index.tsx');
  it('offers chat, payment reports, report history and FAQs', () => {
    for (const id of ['help-${r.key}']) expect(HELP).toContain(id);
    for (const t of ["title: 'Chat with us'", "title: 'Report a payment'", "title: 'Report history'", "title: 'FAQs'"]) expect(HELP).toContain(t);
    expect(HELP).toContain("router.push('/support/help')");
    expect(HELP).toContain("router.push('/support/tickets')");
  });
  it('only offers Call us when a support number is configured', () => {
    expect(HELP).toMatch(/SUPPORT_PHONE\s*\n?\s*\?/);
  });
});
