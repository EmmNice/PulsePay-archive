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

/**
 * A proposal from the server that the customer can confirm.
 *
 * ## Why this type exists on the client at all
 *
 * `POST /api/ai/money-chat` has returned an `actions` array since the Fin planning layer
 * landed, and the server's system prompt tells Fin that "the app is showing the customer a
 * button for each of these" and forbids it from claiming anything was saved. Neither client
 * rendered them, so Fin was describing a budget the customer had no way to accept — honest
 * about a UI that was missing.
 *
 * Every field is the server's and is posted back unchanged. The client never composes the
 * endpoint, the method or the body, which is what keeps the figure the customer confirmed
 * identical to the figure that gets stored. The proposals are parsed deterministically from
 * the customer's own message, never from the model's output.
 *
 * Mirrored in artifacts/pulsepay-web/src/features/fin/FinActions.tsx; there is no shared
 * package between the two clients.
 */
export interface FinAction {
  /** `create_goal` | `create_budget` | `remember_income`. */
  kind: string;
  /** The button text, phrased as the thing it will do. */
  label: string;
  /** One line describing the outcome in full, including the exact amount. */
  summary: string;
  endpoint: string;
  method: 'PUT' | 'POST';
  body: Record<string, unknown>;
  /**
   * Absent means never attempted. `done` is TERMINAL: `POST /api/fin/goals` is not
   * idempotent, so a re-confirmable button is how a customer ends up with two identical
   * savings goals.
   */
  status?: 'running' | 'done' | 'failed';
  /** Why it failed, in the server's words where it gave any. */
  error?: string;
}

/**
 * The cache key a confirmed action invalidates.
 *
 * Derived from the endpoint the server chose rather than from `kind`, so a new action kind
 * pointing at an existing collection refreshes it without another change here. Null when
 * nothing needs refreshing — a stale list is a smaller problem than guessing at a key.
 */
export function queryKeyForFinAction(endpoint: string): string | null {
  if (endpoint.startsWith('/api/fin/goals')) return '/api/fin/goals';
  if (endpoint.startsWith('/api/fin/budgets')) return '/api/fin/budgets';
  if (endpoint.startsWith('/api/fin/memory')) return '/api/fin/memory';
  return null;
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
  /**
   * Things the customer can confirm, proposed for this turn.
   *
   * Deliberately NOT persisted with the conversation — the server stores role and text only,
   * so reopening a thread shows the reply without the buttons. That is the honest behaviour: a
   * proposal was parsed from one message against the balance at that moment, and offering it
   * again days later would be offering a figure nobody re-checked.
   */
  actions?: FinAction[];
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
    /** True only when a prior period with spending existed to compare against. */
    hasPrevious?: boolean;
    /**
     * Whether a percentage is worth rendering at all.
     *
     * Distinct from `hasPrevious`: a baseline can exist and still be far too small to carry a ratio,
     * which is how "↑ 3333%" reached a customer's home screen. Optional so an older payload without
     * it behaves exactly as before.
     */
    comparable?: boolean;
  };
}

export interface FinOpenerGroup {
  /** One word, because it is a chip heading and not a paragraph. */
  title: string;
  prompts: string[];
}

/**
 * The openers, grouped by what the customer is trying to DO.
 *
 * ## Why grouped rather than a flat list
 *
 * The four openers this replaces were all the same kind of question — variations on "what
 * did I spend". They were accurate and answerable, and they also told the customer that
 * describing the past was the whole of what Fin does. Somebody who wanted help deciding
 * whether they could afford something had no reason to think to ask.
 *
 * The headings are the affordance. Understand, plan, decide, track are four different jobs,
 * and seeing them named is what makes it obvious that the last three exist at all.
 *
 * ## Every one of these must be answerable
 *
 * The list is not aspirational. Two of the original openers asked about "this week" and
 * "last month" while the prompt had no clock and a rolling 30-day window, so the screen was
 * advertising questions Fin could not answer — which is worse than offering fewer.
 *
 * Each prompt below maps to something the context now carries:
 *
 *   understand  spendingByCategory, spendingByMerchant, the named periods
 *   plan        planSavings, the measured monthly surplus
 *   decide      assessAffordability, the run rate and committed outgoings
 *   track       the health indicator, the month-end projection
 *
 * `aiLogic.test.ts` asserts the shape. If a prompt is added here for something the backend
 * cannot answer, that is a promise the screen makes and Fin then breaks.
 */
export const FIN_OPENER_GROUPS: FinOpenerGroup[] = [
  {
    title: 'Understand',
    prompts: ['Where is my money going?', 'Who did I send money to this month?'],
  },
  {
    title: 'Plan',
    prompts: ['Help me save ₦500,000', 'What bills do I have coming up?'],
  },
  {
    title: 'Decide',
    prompts: ['Can I afford ₦100,000 right now?', 'What should I cut back on?'],
  },
  {
    title: 'Track',
    prompts: ['How am I doing this month?', 'Give me a financial health check'],
  },
  /*
   * Search is worth an opener because it is the one capability nobody guesses at.
   *
   * Note what these prompts do NOT do: name a search term. Fin can search the narration of
   * every transaction on the account, but only once the customer supplies the WORDING — so an
   * opener like "Find a transaction by its remark" would have Fin search for the phrase "by its
   * remark" and report, accurately and uselessly, that nothing matches.
   *
   * These are deliberately term-free. `searchTermInQuestion` returns null for both, which is
   * what makes the prompt tell Fin to ask what the remark said. The customer's ANSWER is the
   * message that triggers the search. `finOpenerSearchIntent.test.ts` on the server pins that.
   */
  {
    title: 'Find',
    prompts: ['Help me find a payment I made', 'What happened to my failed payment?'],
  },
];

/**
 * The same prompts as a flat list.
 *
 * Kept because the composer's empty state has room for chips but not for headings, and
 * because deriving it here means the two renderings cannot drift apart.
 */
export const FIN_OPENERS = FIN_OPENER_GROUPS.flatMap((g) => g.prompts);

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
  /*
   * The trend compares this period's spending with the one before it. Three cases were
   * previously all rendered as an unexplained "—":
   *
   *   1. No prior period to compare (a new account) — now "New".
   *   2. Spent the same as last period — now "Flat".
   *   3. A real rise or fall — now "↑ 12%" / "↓ 8%", with the arrow making the
   *      direction legible on its own, not only via colour.
   *
   * A bare em-dash told the customer nothing and read as broken, which is exactly what
   * was reported. `hasPrevious` (added to the API) is what lets us tell case 1 from 2 —
   * older clients that don't send it fall back to treating a zero change as "New", which
   * is the safe, non-alarming reading.
   */
  if (!comparison || comparison.hasPrevious === false) {
    return { label: 'New', tone: 'muted' };
  }
  /*
   * A prior period existed but is too small to carry a percentage.
   *
   * This card showed "↑ 3333%" to a real customer: ₦1,000 spent last month against ₦34,328.50 this
   * month. Arithmetically right, and useless — nobody reads 3333% and learns anything except that
   * the screen looks broken, directly above their balance. The server now declares the comparison
   * incomparable rather than rendering the ratio, and both absolute figures are in the payload for a
   * screen that wants to say "₦1,000 then, ₦34,328.50 now".
   *
   * Muted rather than a warning tone: there is nothing here to alarm anyone about, which was the
   * other half of what that 3333% got wrong.
   */
  if (comparison.comparable === false || comparison.direction === 'incomparable') {
    return { label: 'New', tone: 'muted' };
  }
  if (comparison.direction === 'same' || comparison.changePercent === 0) {
    // A prior period existed and spending did not move.
    return { label: comparison.hasPrevious ? 'Flat' : 'New', tone: 'muted' };
  }
  if (comparison.direction === 'up') {
    return { label: `↑ ${Math.abs(comparison.changePercent)}%`, tone: 'warning' };
  }
  if (comparison.direction === 'down') {
    return { label: `↓ ${Math.abs(comparison.changePercent)}%`, tone: 'success' };
  }
  return { label: 'New', tone: 'muted' };
}
