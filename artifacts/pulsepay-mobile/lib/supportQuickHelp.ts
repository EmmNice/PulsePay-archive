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
 * Pure and separate from the screen so the routing can be tested without mounting
 * a FlatList.
 */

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
  /** Feather icon name. */
  icon: string;
}

/**
 * Ordered by how often support is asked, most first.
 *
 * Deliberately short. A list of twenty "popular questions" is a directory nobody
 * reads; five is a list somebody scans. Anything not here is reachable through
 * search, which is directly above it on the screen.
 *
 * ⚠ NO "Office address" entry. The reference design has one and it was explicitly
 * excluded: PulsePay has no branch a customer can walk into, so publishing an
 * address invites a wasted journey. Support is chat and email, and both are one
 * tap away on this screen.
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
  },
  {
    id: 'change-phone',
    question: 'How do I change my phone number?',
    kind: 'route',
    route: '/profile',
    icon: 'smartphone',
  },
  {
    id: 'reset-pin',
    question: 'I forgot my transaction PIN',
    kind: 'route',
    route: '/security',
    icon: 'lock',
  },
  {
    id: 'failed-transfer',
    question: 'My transfer has not arrived',
    kind: 'route',
    // Their own history, where the status and the reference are. A customer
    // chasing a transfer needs the reference before anything else can happen.
    route: '/transactions',
    icon: 'clock',
  },
  {
    id: 'business-account',
    question: 'How do I register my business?',
    kind: 'route',
    route: '/business',
    icon: 'briefcase',
  },
] as const;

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
 * ── NOTE: there is no row-chunking helper here, deliberately ─────────────────
 *
 * I wrote one, on the reasoning that flex-wrap would stretch a trailing odd tile
 * across the full row and break the grid's rhythm. That reasoning is wrong: it
 * applies to `flex: 1` children, not to ones with a fixed `width: '48.5%'`, which
 * is what the grid uses. A lone final tile keeps its half width without any help.
 *
 * So the helper was dead code justified by a false premise, and it is gone. The
 * grid is plain `flexWrap` with a fixed tile width.
 */
