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
 * ## Why this is now "has everything answered", not "is anything here"
 *
 * The rule used to be `nothingToShow && stillTrying`, where `nothingToShow` meant neither the
 * wallet nor the transactions had data. It removed the four skeletons and it left the reveal
 * itself piecemeal, because it stops being true the moment the FIRST query lands: the wallet
 * arrives, the gate opens, and the customer gets a balance card above an empty Recent activity
 * heading, with the account number and the transactions filling in behind it.
 *
 * That is the report — "inside when you open it takes some side to load up slowly, I want
 * everything to come up at once". Waiting for one piece was never the complaint; watching the
 * screen assemble was.
 *
 * So the skeleton now stands until every piece it is standing in for has ANSWERED — data or
 * error, whichever comes. One reveal, with the balance, the account number and the transactions
 * all present in the same frame.
 *
 * Three things this deliberately does not do:
 *
 *   · It does not wait for a SUCCESSFUL answer. `isPending` is false once a query has settled
 *     either way, so a failed wallet reveals the screen and `resolveBalance` says so — the
 *     skeleton cannot express "unavailable", and holding it would be a lie shaped like patience.
 *
 *   · It does not re-appear on a refresh. `isPending` means "no data yet", not "fetching": a
 *     pull-to-refresh and the five-second wallet poll both leave it false, so the screen never
 *     flashes back to grey over data it already has.
 *
 *   · It does not hide data restored from disk. `hydrated` short-circuits it, because a
 *     returning customer already has real figures on hand and putting a skeleton over them to
 *     wait for one straggling query would make the cache actively harmful. Partial hydration is
 *     the case that needs this: a full snapshot leaves nothing pending anyway.
 */
export function shouldShowDashboardSkeleton(input: {
  wallet: QueryFacts;
  transactions: QueryFacts;
  /**
   * The account-number pair — `/api/onboarding/status` and `/api/virtual-account` — collapsed
   * into one set of facts by the caller.
   *
   * Included in the gate because it was the last independent reveal on the screen: the NUBAN
   * appeared INSIDE a balance card that had already been drawn, so the card visibly changed its
   * mind about what it was — a "Verify" pill for a moment, then an account number.
   */
  account: QueryFacts;
  /** The cache was restored from disk this launch, so real figures are already on hand. */
  hydrated?: boolean;
  /**
   * The wait for the slowest piece has gone on too long — see `REVEAL_BUDGET_MS`.
   *
   * Waiting for everything is right when everything is a moment away and wrong when one request
   * has stalled. Without this, a single slow endpoint on a bad Nigerian mobile connection would
   * hold a balance we already have behind a grey box indefinitely, which is a worse screen than
   * the piecemeal one this replaces.
   */
  waitedPastBudget?: boolean;
}): boolean {
  return shouldHoldForOnePaint({
    sections: [input.wallet, input.transactions, input.account],
    hydrated: input.hydrated,
    waitedPastBudget: input.waitedPastBudget,
  });
}

/**
 * One paint for a whole screen, for any screen — the rule above, without the dashboard's field names.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported: *"support screen doesn't load automatically, it loads one after the other — I thought you
 * fixed this issue on all PulsePay app"*. The second half is the important half. The dashboard was
 * fixed; the rule was fixed only for the dashboard's three specific queries, so no other screen could
 * use it, and the support screen was still revealing itself in three independent pieces.
 *
 * That is a design failure and not an oversight: `shouldShowDashboardSkeleton` takes `wallet`,
 * `transactions` and `account`, which is a signature only one screen can ever satisfy. The
 * reasoning inside it was never about wallets. It is about four properties that hold for any screen
 * assembled from several requests, and every one of them was learned the hard way:
 *
 *   · `isPending`, never `isFetching`. "No data yet" and "fetching" are different questions, and
 *     using the second means the skeleton returns on every refresh and every background poll,
 *     flashing grey over figures already on screen.
 *   · An ERRORED section does not hold the gate. `isPending` is false on failure either way, so a
 *     dead endpoint reveals the screen and the section states its own failure. A skeleton cannot
 *     express "unavailable", and holding one is a lie shaped like patience.
 *   · A BUDGET, because waiting for everything is right when everything is a moment away and wrong
 *     when one request has stalled. See `REVEAL_BUDGET_MS`.
 *   · Data restored from disk short-circuits it entirely — a returning customer has real content in
 *     hand, and covering it to wait for one straggler makes the cache actively harmful.
 *
 * `shouldShowDashboardSkeleton` now calls this, so the dashboard and every screen that adopts it
 * cannot drift apart. It keeps its own signature because its three sections have a documented reason
 * to be exactly those three.
 */
export function shouldHoldForOnePaint(input: {
  /**
   * Every section of the screen that comes from the server.
   *
   * All of them, or the gate is decoration: a section left out is a section that will still appear
   * on its own afterwards, which is the defect. The support screen's three are its cases, its topic
   * taxonomy and its notice banner — the banner included precisely because it sits at the TOP, so
   * its late arrival pushes everything below it down.
   */
  sections: readonly QueryFacts[];
  /** The cache was restored from disk this launch, so real content is already on hand. */
  hydrated?: boolean;
  /** The wait for the slowest section has gone on too long — see `REVEAL_BUDGET_MS`. */
  waitedPastBudget?: boolean;
}): boolean {
  if (input.hydrated) return false;
  if (input.waitedPastBudget) return false;
  return input.sections.some((q) => q.isPending);
}

/**
 * How long the dashboard will hold everything back for the sake of one clean reveal.
 *
 * A ceiling, not a delay: the screen paints the instant the last piece answers, and this only
 * decides when to stop waiting. Two and a half seconds is about the point at which a customer
 * stops reading a loading state as "nearly there" and starts reading it as "broken" — and past
 * it, a real balance with the activity list still filling in is plainly better than a skeleton.
 *
 * Every piece that has not answered by then has an honest state of its own to render: the balance
 * card draws a placeholder row or "Balance unavailable" with a retry, the activity section says it
 * could not load, and the card shows the server's next-action pill instead of an account number.
 * Revealing early is therefore degradation, not a lie.
 */
export const REVEAL_BUDGET_MS = 2500;

/**
 * The account-number pair as a single answer.
 *
 * Two queries, one piece of the screen: the balance card cannot be drawn honestly until both
 * have spoken, because one of them says whether there IS an account number and the other says
 * what it is. `hasData` requires both — a status with no account row yet is not an answer about
 * the card's contents — while `isPending` is either still outstanding.
 */
export function combineAccountFacts(status: QueryFacts, account: QueryFacts): QueryFacts {
  return {
    hasData: status.hasData && account.hasData,
    isPending: status.isPending || account.isPending,
    isError: status.isError || account.isError,
  };
}

/**
 * Whether to hold the promo banner's 150px open during the skeleton.
 *
 * The banner is NOT in the paint gate — marketing must never delay a balance — so its slot has
 * to be reserved in the skeleton under exactly the conditions `PromoBanner` will reserve it
 * under a moment later. Otherwise the fix trades one shift for another: a skeleton with no
 * banner block, then a content pass that immediately reserves 150px.
 *
 * `pending` covers "we do not know yet", which is what `PromoBanner` reserves for; `hasBanner`
 * covers the settled case where a campaign really is about to be drawn. When the answer is
 * already "no campaign" — the common case, and the one that was shifting for everybody — no
 * space is held in either pass, and nothing moves at all.
 */
export function shouldReserveBannerSlot(input: { isPending: boolean; bannerCount: number }): boolean {
  return input.isPending || input.bannerCount > 0;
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
 * want — but relying on that is relying on a coercion.
 *
 * The first version returned `{}` for a non-positive interval, on the reasoning that an absent key is
 * more explicit than a falsy value. That was wrong, and wrong in the one direction that matters: an
 * absent key does not mean "off", it means "INHERIT". `queryClient.ts` sets a 15-second
 * `refetchInterval` as a global default, so every caller that asked this function for *no polling*
 * got the global poll instead — the opposite of what it requested, silently, with no way to tell from
 * the call site.
 *
 * So a non-positive interval now returns `refetchInterval: false`, which is react-query's explicit
 * "no timer on this query" and cannot be overridden by a default. `false` rather than `0` because
 * `0` would still be a number a future edit could treat arithmetically.
 */
export function live(intervalMs: number): {
  refetchInterval: number | false;
  refetchIntervalInBackground?: false;
} {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return { refetchInterval: false };
  return { refetchInterval: intervalMs, refetchIntervalInBackground: false };
}
