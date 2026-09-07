/**
 * What the dashboard shows while its data is arriving — decided once, for the whole screen.
 *
 * ## The bug this replaces
 *
 * The screen had FOUR independent loading branches: a grey box for the balance keyed on
 * `walletQ.isLoading`, five grey bars for transactions keyed on `txQ.isLoading`, a banner that
 * rendered `null` and then injected 150px, and an account number that appeared inside an
 * already-rendered card two round trips later. Each resolved at a different moment, so the
 * screen assembled itself in four visible steps with the layout moving between them.
 *
 * That is exactly the report: "components load sequentially in pieces, leaving empty black
 * boxes for several seconds". Not four slow requests — four independently-timed *reveals* of
 * requests that were already concurrent.
 *
 * The fix is one decision for the whole screen: either we have enough to draw the dashboard,
 * or we draw a skeleton whose geometry matches it. One transition, no reflow.
 *
 * ## Why the balance gets its own three-state answer
 *
 * `balance={walletQ.data?.balance ?? 0}` rendered **₦0.00 as a fact** when the wallet request
 * failed. A customer with money in their account, on a bad connection, was shown an empty
 * wallet — indistinguishable from having been debited to nothing. "We could not load this" and
 * "you have nothing" are opposite claims and the screen had no way to say the first.
 *
 * Pure — no `react-native`, no React — so the rules above are unit-testable. Every test in this
 * package tests pure modules, because React Native's Flow-typed source defeats the transform.
 */

/** Enough of a React Query result to decide with. Keeps this module free of the library. */
export interface QueryFacts {
  /** True when a value is held — hydrated from disk or freshly fetched. */
  hasData: boolean;
  /** True while the FIRST load is outstanding (no data yet). */
  isPending: boolean;
  isError: boolean;
}

/**
 * Whether to draw the unified skeleton instead of the dashboard.
 *
 * The rule is "do we have anything real to show": the skeleton is for a genuinely cold first
 * launch, and once disk hydration is in play a returning customer should essentially never see
 * it. Deliberately NOT `walletPending || txPending` — that is the four-branch bug in one
 * expression, and it would flash the skeleton back on every pull-to-refresh.
 *
 * Note `isError` does not force the skeleton. A failed wallet with no data is a screen that
 * must say so, which the skeleton cannot; see `resolveBalance`.
 */
export function shouldShowDashboardSkeleton(input: {
  wallet: QueryFacts;
  transactions: QueryFacts;
}): boolean {
  const nothingToShow = !input.wallet.hasData && !input.transactions.hasData;
  const stillTrying = input.wallet.isPending || input.transactions.isPending;
  return nothingToShow && stillTrying;
}

export type BalanceDisplay =
  /** No figure yet and still loading. The card draws its own placeholder row. */
  | { kind: 'pending' }
  /**
   * A figure to show. `stale` means it came from a previous session and has not been
   * confirmed yet — the card discloses that rather than presenting it as current.
   */
  | { kind: 'amount'; amount: number; stale: boolean }
  /**
   * We could not establish a balance. NOT zero. The card says so and offers a retry.
   */
  | { kind: 'unavailable' };

/**
 * Turn a wallet query into something the card can render honestly.
 *
 * `revalidating` is the caller's `isFetching` — true while a background refresh runs over
 * hydrated data. Combined with `hydratedFromDisk`, it is what produces the "remembered figure,
 * confirming now" state instead of silently showing this morning's balance as live.
 */
export function resolveBalance(input: {
  /**
   * As the API sends it: `/api/wallet` serialises a Postgres `numeric`, so this arrives as
   * the STRING `"19000.00"` despite the type once claiming `number`. Accepting both is
   * deliberate — the same coercion `formatNaira` does, and the same trap that once hid the
   * missing thousands separators on this very card.
   */
  balance: string | number | null | undefined;
  isPending: boolean;
  isError: boolean;
  /** The value on screen originated from the disk snapshot, not from this session. */
  hydratedFromDisk: boolean;
  revalidating: boolean;
}): BalanceDisplay {
  /*
   * Parsed, not cast. A value that does not parse to a finite number is NOT zero — that is
   * the whole point of this function — so it falls through to the unavailable/pending branches
   * below rather than becoming ₦0.00.
   */
  const parsed =
    typeof input.balance === 'number'
      ? input.balance
      : typeof input.balance === 'string' && input.balance.trim() !== ''
        ? Number(input.balance)
        : NaN;
  const hasNumber = Number.isFinite(parsed);

  if (hasNumber) {
    return {
      kind: 'amount',
      amount: parsed,
      /*
       * Only stale while the confirmation is actually outstanding. Once the refetch lands,
       * `revalidating` goes false and the same number stops being labelled — which is right:
       * the figure has now been confirmed, even if it did not change.
       */
      stale: input.hydratedFromDisk && input.revalidating,
    };
  }

  /*
   * No number. Order matters: an error with nothing cached is `unavailable`, and only a
   * still-in-flight first load is `pending`. Checking `isPending` first would render a
   * permanent spinner for a request that has already failed.
   */
  if (input.isError) return { kind: 'unavailable' };
  if (input.isPending) return { kind: 'pending' };

  /*
   * Neither loading nor errored, and still no number — a response that did not carry a
   * balance. Treated as unavailable rather than zero, for the reason in the module docblock.
   */
  return { kind: 'unavailable' };
}

/**
 * "Last updated" wording for a hydrated figure.
 *
 * Coarse on purpose. The point is to tell the customer this is a remembered number, not to
 * time it — "2 hours ago" and "2 hours and 14 minutes ago" carry the same meaning and the
 * second invites them to read precision into a figure that is by definition unconfirmed.
 *
 * Returns null when there is nothing honest to say, which must render as no label at all.
 */
export function describeCacheAge(ageMs: number | null | undefined): string | null {
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 0) return null;

  const minutes = Math.floor(ageMs / 60_000);
  // Under a minute is "now" for a figure we are about to confirm anyway; no label.
  if (minutes < 1) return null;
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;

  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}


/**
 * React Query options for a query that should keep itself up to date while on screen.
 * ─────────────────────────────────────────────────────────────────────────────
 * Money arriving should appear without the customer pulling to refresh. That is most of what makes an
 * app feel like a bank rather than a form.
 *
 * ## The two flags that make this safe rather than expensive
 *
 * `refetchIntervalInBackground: false` — the default, restated because it is the whole safety
 * property and a future edit that flips it would be invisible. React Query pauses an interval when
 * the app is not focused, so a phone in a pocket makes no requests. Without it, every installed copy
 * of the app would poll for ever on a mobile data allowance, to update a screen nobody is looking at.
 *
 * `refetchOnWindowFocus` is left alone. Returning to the app already triggers a refetch through the
 * app-state listener React Query installs, and adding another would double the request on resume.
 *
 * ## Why an interval of 0 must mean "no timer" and not "poll continuously"
 *
 * React Query treats `refetchInterval: 0` as falsy and disables the timer, which is the behaviour we
 * want — but relying on that is relying on a coercion. Returning an object with no
 * `refetchInterval` key at all is explicit, and it means a spec that has not opted in cannot be
 * accidentally polled by a truthiness bug.
 */
export function live(intervalMs: number): {
  refetchInterval?: number;
  refetchIntervalInBackground?: false;
} {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return {};
  return { refetchInterval: intervalMs, refetchIntervalInBackground: false };
}
