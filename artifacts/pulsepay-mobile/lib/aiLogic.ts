/**
 * Fin (money assistant) presentation logic — pure, no React Native imports.
 *
 * The two pieces worth testing without a renderer are (1) how a reply is parsed
 * into text / amount-table / bullet blocks, ported verbatim from the web app's
 * features/fin/FinMessage.tsx so both apps format Fin identically, and (2) how
 * saved conversations are grouped into Today / Yesterday / Earlier.
 *
 * Deliberately NOT a markdown library: Fin is instructed to emit only bold,
 * hyphen bullets and `Label: ₦amount` rows. A full markdown renderer would add
 * weight and an injection surface to interpret syntax Fin never produces.
 */

export type FinRole = 'user' | 'assistant';

export interface SavedTurn {
  role: FinRole;
  text: string;
  createdAt: string;
  degraded?: boolean;
}

export interface SavedConversation {
  id: number | null;
  title: string | null;
  turns: SavedTurn[];
}

export interface FinConversationSummary {
  id: number;
  title: string | null;
  preview: string | null;
  updatedAt: string;
  createdAt: string;
  messageCount: number;
  active: boolean;
}

export interface FinMessageModel {
  role: FinRole;
  text: string;
  /** Epoch ms, so ordering and time labels do not re-parse the ISO string. */
  ts: number;
  degraded?: boolean;
  /** True while this turn is still being delivered to the server. */
  sending?: boolean;
  /** Set when the send failed, so the row can say so. */
  failed?: boolean;
}

export interface MoneySummaryData {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  transactionCount?: number;
  dailyAverage?: number;
  periodComparison?: {
    previousPeriodOut?: number;
    changePercent: number;
    direction: 'up' | 'down' | 'same' | string;
  };
}

/**
 * Openers, each answerable from the transaction data Fin is given.
 */
export const FIN_OPENERS = [
  'How much did I spend this week?',
  'What are my top spending categories?',
  'Am I spending more than last month?',
  'Where is my money actually going?',
];

/** Map the server's saved turns into the client message model. */
export function turnsToMessages(turns: SavedTurn[] | undefined | null): FinMessageModel[] {
  return (turns ?? []).map((t) => ({
    role: t.role,
    text: t.text,
    ts: new Date(t.createdAt).getTime(),
    degraded: t.degraded,
  }));
}

/** `**Electricity:** ₦2,000.00` → label + amount. */
const AMOUNT_ROW =
  /^[-*]\s+(?:\*\*)?([^*:]{1,48}?)(?:\*\*)?\s*:\s*(?:\*\*)?\s*([₦$][\d,]+(?:\.\d{2})?)(?:\*\*)?\s*$/;

/** A plain hyphen bullet with no amount. */
const PLAIN_BULLET = /^[-*]\s+(.*)$/;

export type FinBlock =
  | { kind: 'text'; lines: string[] }
  | { kind: 'rows'; rows: { label: string; amount: string }[] }
  | { kind: 'bullets'; items: string[] };

/**
 * Group a reply into blocks. Consecutive amount rows become one table so they
 * share an alignment column.
 */
export function parseFinBlocks(text: string): FinBlock[] {
  const blocks: FinBlock[] = [];

  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trimEnd();
    const amountMatch = line.match(AMOUNT_ROW);

    if (amountMatch) {
      const row = { label: amountMatch[1].trim(), amount: amountMatch[2].trim() };
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'rows') last.rows.push(row);
      else blocks.push({ kind: 'rows', rows: [row] });
      continue;
    }

    const bulletMatch = line.match(PLAIN_BULLET);
    if (bulletMatch) {
      const item = bulletMatch[1].trim();
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'bullets') last.items.push(item);
      else blocks.push({ kind: 'bullets', items: [item] });
      continue;
    }

    if (!line.trim()) {
      if (blocks.length && blocks[blocks.length - 1].kind !== 'text') continue;
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'text' && last.lines[last.lines.length - 1] !== '') last.lines.push('');
      continue;
    }

    const last = blocks[blocks.length - 1];
    if (last?.kind === 'text') last.lines.push(line);
    else blocks.push({ kind: 'text', lines: [line] });
  }

  return blocks;
}

export interface BoldSegment {
  text: string;
  bold: boolean;
}

/** Split a line on `**bold**`, the only inline syntax Fin is allowed to emit. */
export function splitBold(text: string): BoldSegment[] {
  return String(text ?? '')
    .split(/\*\*(.+?)\*\*/g)
    .map((part, i) => ({ text: part, bold: i % 2 === 1 }))
    .filter((seg) => seg.text.length > 0);
}

export type ConversationGroup = 'Today' | 'Yesterday' | 'Earlier';

export const CONVERSATION_GROUP_ORDER: ConversationGroup[] = ['Today', 'Yesterday', 'Earlier'];

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Which bucket a conversation's timestamp falls in. `now` injected for tests. */
export function conversationGroup(iso: string, now: Date = new Date()): ConversationGroup {
  const then = new Date(iso);
  const today = startOfDay(now);
  const thatDay = startOfDay(then);
  if (thatDay === today) return 'Today';
  if (thatDay === today - 86_400_000) return 'Yesterday';
  return 'Earlier';
}

/** Group conversations into ordered, non-empty buckets by `updatedAt`. */
export function groupConversations(
  conversations: FinConversationSummary[],
  now: Date = new Date(),
): { group: ConversationGroup; items: FinConversationSummary[] }[] {
  return CONVERSATION_GROUP_ORDER.map((group) => ({
    group,
    items: conversations.filter((c) => conversationGroup(c.updatedAt, now) === group),
  })).filter((g) => g.items.length > 0);
}

export type TrendTone = 'warning' | 'success' | 'muted';

/**
 * Spending-trend badge. Spending UP is a warning (money going out faster), DOWN
 * is success — matching the web summary strip.
 */
export function trendPresentation(comparison: MoneySummaryData['periodComparison']): {
  label: string;
  tone: TrendTone;
} {
  if (!comparison || comparison.direction === 'same' || comparison.changePercent === 0) {
    return { label: '—', tone: 'muted' };
  }
  const sign = comparison.changePercent > 0 ? '+' : '';
  const label = `${sign}${comparison.changePercent}%`;
  if (comparison.direction === 'up') return { label, tone: 'warning' };
  if (comparison.direction === 'down') return { label, tone: 'success' };
  return { label, tone: 'muted' };
}
