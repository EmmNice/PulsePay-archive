import { describe, expect, it } from 'vitest';
import {
  conversationGroup,
  groupConversations,
  parseFinBlocks,
  splitBold,
  trendPresentation,
  turnsToMessages,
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
