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

export type { FinDestination } from './finDestinations';
import type { FinDestination } from './finDestinations';

export interface FinAction {
  /** Server-issued action id. The confirmation needs nothing else. */
  id?: string;
  kind: string;
  label: string;
  summary: string;
  endpoint: string;
  method: 'PUT' | 'POST';
  body: Record<string, unknown>;
  /** True when the transaction PIN is required, as for any other debit mandate. */
  requiresPin?: boolean;
  status?: 'idle' | 'running' | 'done' | 'failed';
  error?: string;
  /** What the backend reported. Shown instead of a generic success line. */
  result?: string;
  /**
   * A screen offered by the CONFIRMATION, once the action has run.
   *
   * Creating a Vault is the case this exists for: Fin opens it, and the automatic saving on it needs
   * the transaction PIN and so belongs to the Vault screen. The confirm response hands back the
   * Vault's id, and the customer taps through from the card they are already looking at.
   *
   * Set by the client from the response, never present on the initial proposal.
   */
  destination?: FinDestination;
}

export function queryKeyForFinAction(endpoint: string): string | null {
  if (endpoint.startsWith('/api/fin/goals')) return '/api/fin/goals';
  if (endpoint.startsWith('/api/fin/budgets')) return '/api/fin/budgets';
  if (endpoint.startsWith('/api/fin/memory')) return '/api/fin/memory';
  return null;
}

/**
 * Which cached list to refresh after an action, resolved from its KIND.
 *
 * The endpoint used to name the record type, so it could be read from the URL. It no longer can:
 * every action now confirms against `/api/fin/actions/<id>/confirm`, which is the whole point —
 * the client does not choose what an action does. The kind is what remains, and it is the more
 * honest thing to switch on anyway.
 */
export function queryKeyForFinActionKind(kind: string): string | null {
  switch (kind) {
    case 'create_goal':
      return '/api/fin/goals';
    case 'create_budget':
      return '/api/fin/budgets';
    case 'remember_income':
      return '/api/fin/memory';
    /*
     * `create_vault` refreshes the Vault list, and `create_auto_fund`/`update_auto_fund` are kept
     * here deliberately even though Fin can no longer propose them.
     *
     * Setting up automatic saving needs the transaction PIN, so it moved to the Vault screen and
     * those kinds are off the server's allowlist. But a proposal recorded before that change can
     * still be sitting in a customer's open chat, and tapping it must still invalidate the right
     * cache rather than silently leaving a stale list on screen.
     */
    case 'create_vault':
    case 'create_auto_fund':
    case 'update_auto_fund':
      return '/api/vault';
    case 'create_subscription':
      return '/api/subscriptions';
    default:
      return null;
  }
}

export interface FinMessageModel {
  role: FinRole;
  text: string;
  ts: number;
  degraded?: boolean;
  sending?: boolean;
  failed?: boolean;
  actions?: FinAction[];
  /**
   * Screens offered alongside this reply. Separate from `actions` because nothing here executes.
   *
   * Every element of `actions` is confirmed by POSTing its endpoint. These are navigation only — no
   * endpoint, no request, no server state changed by tapping one.
   */
  destinations?: FinDestination[];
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
    hasPrevious?: boolean;
    comparable?: boolean;
  };
}

export interface FinOpenerGroup {
  title: string;
  prompts: string[];
}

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
  {
    title: 'Find',
    prompts: ['Help me find a payment I made', 'What happened to my failed payment?'],
  },
];

export const FIN_OPENERS = FIN_OPENER_GROUPS.flatMap((g) => g.prompts);

export function turnsToMessages(turns: SavedTurn[] | undefined | null): FinMessageModel[] {
  return (turns ?? []).map((t) => ({
    role: t.role,
    text: t.text,
    ts: new Date(t.createdAt).getTime(),
    degraded: t.degraded,
  }));
}

const AMOUNT_ROW =
  /^[-*]\s+(?:\*\*)?([^*:]{1,48}?)(?:\*\*)?\s*:\s*(?:\*\*)?\s*([₦$][\d,]+(?:\.\d{2})?)(?:\*\*)?\s*$/;

const PLAIN_BULLET = /^[-*]\s+(.*)$/;

export type FinBlock =
  | { kind: 'text'; lines: string[] }
  | { kind: 'rows'; rows: { label: string; amount: string }[] }
  | { kind: 'bullets'; items: string[] };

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

export function conversationGroup(iso: string, now: Date = new Date()): ConversationGroup {
  const then = new Date(iso);
  const today = startOfDay(now);
  const thatDay = startOfDay(then);
  if (thatDay === today) return 'Today';
  if (thatDay === today - 86_400_000) return 'Yesterday';
  return 'Earlier';
}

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

export function trendPresentation(comparison: MoneySummaryData['periodComparison']): {
  label: string;
  tone: TrendTone;
} {
  if (!comparison || comparison.hasPrevious === false) {
    return { label: 'New', tone: 'muted' };
  }
  if (comparison.comparable === false || comparison.direction === 'incomparable') {
    return { label: 'New', tone: 'muted' };
  }
  if (comparison.direction === 'same' || comparison.changePercent === 0) {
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
