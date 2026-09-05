import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  conversationGroup,
  groupConversations,
  parseFinBlocks,
  splitBold,
  trendPresentation,
  turnsToMessages,
  FIN_OPENERS,
  FIN_OPENER_GROUPS,
  type FinConversationSummary,
} from '../aiLogic';

describe('parseFinBlocks', () => {
  it('renders a plain paragraph as a text block', () => {
    const blocks = parseFinBlocks('You spent a lot on data this month.');
    expect(blocks).toEqual([{ kind: 'text', lines: ['You spent a lot on data this month.'] }]);
  });

  it('groups consecutive amount rows into one table', () => {
    const text = '- **Electricity:** ₦2,000.00\n- **Data:** ₦1,500.50';
    const blocks = parseFinBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({
      kind: 'rows',
      rows: [
        { label: 'Electricity', amount: '₦2,000.00' },
        { label: 'Data', amount: '₦1,500.50' },
      ],
    });
  });

  it('treats hyphen lines without an amount as bullets', () => {
    const blocks = parseFinBlocks('- Save more\n- Spend less');
    expect(blocks).toEqual([{ kind: 'bullets', items: ['Save more', 'Spend less'] }]);
  });

  it('separates a paragraph, a table and a trailing paragraph', () => {
    const text = 'Here is your spend:\n- **Airtime:** ₦500.00\n\nThat is higher than usual.';
    const blocks = parseFinBlocks(text);
    expect(blocks.map((b) => b.kind)).toEqual(['text', 'rows', 'text']);
  });

  it('does not throw on empty or nullish input', () => {
    expect(parseFinBlocks('')).toEqual([]);
    // @ts-expect-error deliberate nullish
    expect(parseFinBlocks(null)).toEqual([]);
  });
});

describe('splitBold', () => {
  it('marks the bold spans', () => {
    expect(splitBold('spent **₦2,000** today')).toEqual([
      { text: 'spent ', bold: false },
      { text: '₦2,000', bold: true },
      { text: ' today', bold: false },
    ]);
  });
  it('returns a single plain segment when there is no bold', () => {
    expect(splitBold('nothing bold')).toEqual([{ text: 'nothing bold', bold: false }]);
  });
});

describe('turnsToMessages', () => {
  it('maps saved turns into the client model with epoch timestamps', () => {
    const iso = '2026-08-18T09:30:00.000Z';
    const msgs = turnsToMessages([{ role: 'assistant', text: 'hi', createdAt: iso, degraded: true }]);
    expect(msgs).toEqual([{ role: 'assistant', text: 'hi', ts: new Date(iso).getTime(), degraded: true }]);
  });
  it('handles null/undefined turns', () => {
    expect(turnsToMessages(null)).toEqual([]);
    expect(turnsToMessages(undefined)).toEqual([]);
  });
});

describe('conversationGroup / groupConversations', () => {
  const NOW = new Date('2026-08-18T12:00:00.000Z');
  const conv = (id: number, updatedAt: string): FinConversationSummary => ({
    id,
    title: `c${id}`,
    preview: null,
    updatedAt,
    createdAt: updatedAt,
    messageCount: 2,
    active: false,
  });

  it('buckets by day relative to now', () => {
    expect(conversationGroup('2026-08-18T08:00:00Z', NOW)).toBe('Today');
    expect(conversationGroup('2026-08-17T23:00:00Z', NOW)).toBe('Yesterday');
    expect(conversationGroup('2026-08-01T10:00:00Z', NOW)).toBe('Earlier');
  });

  it('produces ordered, non-empty groups', () => {
    const grouped = groupConversations(
      [conv(1, '2026-08-18T08:00:00Z'), conv(2, '2026-08-10T08:00:00Z')],
      NOW,
    );
    expect(grouped.map((g) => g.group)).toEqual(['Today', 'Earlier']);
    expect(grouped[0].items.map((c) => c.id)).toEqual([1]);
  });
});

describe('trendPresentation', () => {
  it('treats rising spend as a warning and falling spend as success, with a direction arrow', () => {
    // The arrow makes direction legible without relying on colour alone.
    expect(trendPresentation({ changePercent: 12, direction: 'up', hasPrevious: true })).toEqual({ label: '↑ 12%', tone: 'warning' });
    expect(trendPresentation({ changePercent: -8, direction: 'down', hasPrevious: true })).toEqual({ label: '↓ 8%', tone: 'success' });
  });

  it('says "New" when there is no prior period to compare — not a cryptic dash', () => {
    // This is the reported case: a fresh account with one month of data.
    expect(trendPresentation(undefined)).toEqual({ label: 'New', tone: 'muted' });
    expect(trendPresentation({ changePercent: 0, direction: 'same', hasPrevious: false })).toEqual({ label: 'New', tone: 'muted' });
  });

  it('says "Flat" when a prior period existed and spending did not move', () => {
    // Distinct from "New": there IS history, it just did not change.
    expect(trendPresentation({ changePercent: 0, direction: 'same', hasPrevious: true })).toEqual({ label: 'Flat', tone: 'muted' });
  });

  it('treats a missing hasPrevious (older API) as "New" rather than alarming', () => {
    // Backward compatibility: a zero change with no hasPrevious field falls back safely.
    expect(trendPresentation({ changePercent: 0, direction: 'same' })).toEqual({ label: 'New', tone: 'muted' });
  });
});


/**
 * The suggested prompts are a promise the screen makes on Fin's behalf.
 *
 * Two of the original four asked about "this week" and "last month" while the backend had no
 * clock and a rolling 30-day window, so the screen was advertising questions Fin then had to
 * decline. That is worse than offering fewer prompts: the customer's first experience of the
 * assistant is it failing at something the app suggested.
 *
 * So these assertions are about the promise, not the copy. Each group has to correspond to
 * something the context actually carries, and the two clients have to offer the same list.
 */
describe('the suggested prompts', () => {
  it('covers every distinct job, not several ways of asking one question', () => {
    /*
     * The four this replaced were variations on "what did I spend" — accurate, and collectively
     * an advertisement that describing the past was the whole of what Fin does. Somebody wanting
     * help deciding whether they could afford something had no reason to think to ask.
     *
     * `Find` is the fifth, added when Fin gained narration search across the whole account. It
     * is the capability nobody guesses at: the other four are things you might assume a money
     * assistant does, while "ask it to find the transaction you wrote 'school fees' on" has to
     * be offered or it is never used.
     */
    expect(FIN_OPENER_GROUPS.map((g) => g.title)).toEqual([
      'Understand',
      'Plan',
      'Decide',
      'Track',
      'Find',
    ]);
  });

  it('keeps the Find prompts free of a search term', () => {
    /*
     * These are sent verbatim as the customer's message. An opener naming a term — "Find a
     * transaction by its remark" — would have the server search for the phrase "by its remark"
     * and report, accurately and uselessly, that nothing matches.
     *
     * Term-free openers parse to null, which is what makes Fin ASK what the remark said; the
     * customer's reply is the message that triggers the search. The server pins the parser side
     * of this contract in fin/__tests__/finOpenerSearchIntent.test.ts, against these exact
     * strings read out of this file.
     */
    const find = FIN_OPENER_GROUPS.find((g) => g.title === 'Find');
    expect(find).toBeDefined();
    expect(find!.prompts).toEqual([
      'Help me find a payment I made',
      'What happened to my failed payment?',
    ]);
  });

  it('gives every group at least two prompts, so a heading is never orphaned', () => {
    for (const group of FIN_OPENER_GROUPS) {
      expect(group.prompts.length, group.title).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps the flat list derived, so the two renderings cannot drift', () => {
    // The composer's empty state has room for chips but not for headings.
    expect(FIN_OPENERS).toEqual(FIN_OPENER_GROUPS.flatMap((g) => g.prompts));
  });

  it('asks every prompt as a question or an instruction, never a bare noun', () => {
    for (const prompt of FIN_OPENERS) {
      expect(prompt.length, prompt).toBeGreaterThan(12);
      expect(/[?]$|^(Help|Give|What|Can|Who|Where|How)/.test(prompt), prompt).toBe(true);
    }
  });

  it('lists no duplicates', () => {
    expect(new Set(FIN_OPENERS).size).toBe(FIN_OPENERS.length);
  });

  it('writes naira amounts in full, the way the voice standard requires', () => {
    /*
     * "Help me save ₦500k" would be the app itself breaking the rule Fin is held to —
     * amounts in full, with separators. The prompt is also what gets sent verbatim.
     */
    for (const prompt of FIN_OPENERS) {
      expect(/₦\d+k/i.test(prompt), prompt).toBe(false);
      if (prompt.includes('₦')) {
        expect(/₦\d{1,3}(,\d{3})+/.test(prompt), prompt).toBe(true);
      }
    }
  });

  it('offers the same prompts as the web client', () => {
    /*
     * There is no shared package between the clients, so the list exists twice. A customer
     * who uses both should not find that one of them offers to help plan a savings goal and
     * the other does not.
     */
    const webFile = join(
      import.meta.dirname,
      '..', '..', '..',
      'pulsepay-web', 'src', 'pages', 'MoneyAI.tsx',
    );
    const web = readFileSync(webFile, 'utf8');
    for (const group of FIN_OPENER_GROUPS) {
      expect(web, `web is missing the ${group.title} group`).toContain(`title: "${group.title}"`);
      for (const prompt of group.prompts) {
        expect(web, `web is missing the prompt: ${prompt}`).toContain(prompt);
      }
    }
  });
});
