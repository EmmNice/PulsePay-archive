/**
 * The "Help you may need" list on the Support Centre.
 *
 * ## Why this is a curated list and not the topic taxonomy
 *
 * The topic grid answers "what is your problem in?" — it routes into the report
 * form and its categories come from the server so a new one does not need an app
 * release. This list answers a different question: "how do I do X?"
 *
 * Those are the questions support actually receives most, and they have ANSWERS
 * rather than destinations. Sending "How do I increase my limit?" into a
 * report-an-issue form would be absurd — the customer does not have an issue,
 * they have a task, and the app already has a screen for it.
 *
 * So each entry routes somewhere that resolves it, and the ones with no screen
 * fall through to chat with the question pre-filled.
 *
 * ## Why it is not fetched from the server
 *
 * Every destination here is a route in this bundle. A server-driven list could
 * name a screen this build does not have, which is a dead tap — worse than a
 * slightly stale list. The topic grid can be server-driven precisely because its
 * destination is always the same form.
 *
 * Pure and separate from the screen so the routing and the tab grouping can be
 * tested without mounting the screen.
 */

/**
 * The tab a quick-help question sits under on the "Help you may need" panel.
 *
 * Mirrors the reference's Hot issues / Transaction / Account tabs. An item can
 * belong to more than one — "How do I increase my limit?" is both a hot issue and
 * an account task — so this is a set rather than a single value.
 */
export type QuickHelpGroup = 'hot' | 'transaction' | 'account';

export interface QuickHelpItem {
  id: string;
  /** Phrased as the customer would ask it. */
  question: string;
  /**
   * Where it goes.
   *
   * `route` resolves the task directly. `chat` hands it to the assistant with the
   * question as the opening message, so the customer does not have to retype it.
   */
  kind: 'route' | 'chat';
  route?: string;
  /** Feather icon name. Kept for callers that want an icon; the panel numbers rows. */
  icon: string;
  /** Which panel tab(s) this appears under. Never empty. */
  groups: readonly QuickHelpGroup[];
}

/**
 * Ordered by how often support is asked, most first, and split across the panel
 * tabs by `groups`.
 *
 * Deliberately short. A list of twenty "popular questions" is a directory nobody
 * reads; a handful per tab is a list somebody scans. Anything not here is reachable
 * from the topic grid above it, which opens a case on any category.
 *
 * ⚠ NO "Office address" entry. The reference design has one and it was explicitly
 * excluded: PulsePay has no branch a customer can walk into, so publishing an
 * address invites a wasted journey. Support is Live chat, and it is one tap away
 * at the bottom of this screen.
 */
export const QUICK_HELP: readonly QuickHelpItem[] = [
  {
    id: 'increase-limit',
    question: 'How do I increase my limit?',
    kind: 'route',
    // The tier screen states the current ceiling and what raises it, which is the
    // actual answer — not a description of the answer.
    route: '/kyc',
    icon: 'trending-up',
    groups: ['hot', 'account'],
  },
  {
    id: 'failed-transfer',
    question: 'My transfer has not arrived',
    kind: 'route',
    // Their own history, where the status and the reference are. A customer
    // chasing a transfer needs the reference before anything else can happen.
    route: '/transactions',
    icon: 'clock',
    groups: ['hot', 'transaction'],
  },
  {
    id: 'change-phone',
    question: 'How do I change my phone number?',
    kind: 'route',
    route: '/profile',
    icon: 'smartphone',
    groups: ['hot', 'account'],
  },
  {
    id: 'wrong-recipient',
    question: 'I sent money to the wrong account',
    // No screen resolves this — it needs a person to attempt a recall. Chat carries
    // the question through and routes it, rather than dead-ending on a form.
    kind: 'chat',
    icon: 'alert-triangle',
    groups: ['transaction'],
  },
  {
    id: 'pending-transaction',
    question: 'Why is my transaction still pending?',
    kind: 'route',
    route: '/transactions',
    icon: 'loader',
    groups: ['transaction'],
  },
  {
    id: 'reset-pin',
    question: 'I forgot my transaction PIN',
    kind: 'route',
    route: '/security',
    icon: 'lock',
    groups: ['account'],
  },
  {
    id: 'statement',
    question: 'How do I download my statement?',
    kind: 'route',
    route: '/transactions',
    icon: 'file-text',
    groups: ['account'],
  },
  {
    id: 'business-account',
    question: 'How do I register my business?',
    kind: 'route',
    route: '/business',
    icon: 'briefcase',
    groups: ['account'],
  },
] as const;

/**
 * The tabs on the "Help you may need" panel, in display order.
 *
 * Held here rather than in the screen so the grouping and its labels are one
 * source of truth with the items, and so the "every tab has something under it"
 * property can be tested without mounting the panel.
 */
export const QUICK_HELP_TABS: readonly { id: QuickHelpGroup; label: string }[] = [
  { id: 'hot', label: 'Hot issues' },
  { id: 'transaction', label: 'Transaction' },
  { id: 'account', label: 'Account' },
] as const;

/** The quick-help questions under a given tab, in list order. */
export function quickHelpFor(group: QuickHelpGroup): QuickHelpItem[] {
  return QUICK_HELP.filter((item) => item.groups.includes(group));
}

/**
 * Where a quick-help item should take the customer.
 *
 * Returns a route string plus optional params rather than navigating, so this is
 * testable and the screen keeps ownership of navigation.
 *
 * A `chat` item carries its question through as `prefill`, because the point of
 * tapping a stated question is not having to type it again.
 */
export function quickHelpDestination(item: QuickHelpItem): {
  pathname: string;
  params?: Record<string, string>;
} {
  if (item.kind === 'route' && item.route) {
    return { pathname: item.route };
  }
  return { pathname: '/support/chat', params: { prefill: item.question } };
}

/*
 * ── NOTE: no row-chunking helper, deliberately ───────────────────────────────
 *
 * The topic grid on the screen is a plain `flexWrap` with fixed-width tiles, and a
 * lone final tile keeps its width without help — a chunking helper would be dead
 * code. Grouping for the panel tabs is `quickHelpFor`, above, which filters rather
 * than chunks.
 */
