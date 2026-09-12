/**
 * Subscription presentation + validation logic — pure, no React Native imports,
 * so the status/validation/date rules are unit-tested without a device.
 *
 * Mirrors the api-server contract (src/routes/routes.ts subscription handlers and
 * lib/db subscriptions table): the client validates exactly what the server does
 * so the Create button is only enabled for a request that will succeed, and money
 * never leaves on a request the server would have rejected.
 */

export type SubscriptionFrequency =
  | 'daily'
  | 'weekly'
  | 'every_2_weeks'
  | 'every_3_weeks'
  | 'monthly'
  | 'yearly';

/**
 * Mirrors `SUBSCRIPTION_STATUS` in the server's `subscriptions/policy.ts`.
 *
 * `PAUSED` is the customer's own stop, and it is new. Its absence is what forced the detail
 * screen's on/off toggle to call CANCEL for its off position — so "skip this month" destroyed the
 * subscription, irreversibly, because resume only accepted `SUSPENDED`.
 */
export type SubscriptionStatus = 'ACTIVE' | 'PAST_DUE' | 'PAUSED' | 'SUSPENDED' | 'CANCELLED';

export interface Subscription {
  id: number;
  walletId: number;
  name: string;
  amount: string;
  frequency: string;
  nextPaymentDate: string;
  isActive: boolean;
  status?: SubscriptionStatus | null;
  retryCount?: number | null;
  nextRetryAt?: string | null;
  lastChargedAt?: string | null;
  lastFailureReason?: string | null;
  currentCycleKey?: string | null;
  createdAt?: string | null;
  /*
   * ── The server's cleaned display fields ───────────────────────────────────────
   *
   * `GET /api/subscriptions` now attaches these on READ (see the api-server's
   * `subscriptions/displaySerialiser.ts`). Both OPTIONAL, and both deliberately so: an app build
   * outlives a server rollback, and a missing field must fall back to the local derivation rather
   * than render "undefined".
   *
   * `name` is still the raw stored value and is still what the edit form round-trips — these are
   * additions, not replacements.
   */
  /** `name`, cleaned. Absent when `name` needed no cleaning. */
  displayTitle?: string | null;
  /** What the renewal buys — "DStv Padi · Smartcard 2488 6242 55". Absent when there is no biller. */
  displayTarget?: string | null;
  /*
   * ── The charge breakdown, also DISPLAY-only ───────────────────────────────────
   *
   * `amount` above is the stored PACKAGE price. It is not what a cable or electricity cycle
   * actually costs: the engine adds the `vas_convenience_fees` convenience fee on top of it, which
   * is why the card read ₦4,400.00 while the billing history under it read ₦4,600.00 — two real
   * figures, one above the other, neither labelled.
   *
   * Both of these are absent unless there IS a fee, so the fallback (render `amount` alone, as
   * before) is the normal path. See the api-server's `subscriptions/displaySerialiser.ts`.
   */
  /** The convenience fee included in `displayExpectedTotal`, as a 2dp string. */
  displayConvenienceFee?: string | null;
  /** Package price + convenience fee — the charge to expect for the next cycle. */
  displayExpectedTotal?: string | null;
}

/** A subscription's price as a customer should read it: one figure, optionally explained. */
export interface SubscriptionChargeDisplay {
  /** The figure to show large. The expected total when there is a fee, else the stored amount. */
  headline: string;
  /** What the headline is made of. Null when there is nothing to explain. */
  caption: string | null;
}

/**
 * What to print where the subscription price goes.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The reported defect
 *
 * The subscription card showed ₦4,400.00; the billing history directly below it showed ₦4,600.00.
 * Both were correct. ₦4,400 is `subscriptions.amount`, the stored package price. ₦4,600 is what was
 * debited — that package plus a ₦200 convenience fee. The card stated the smaller number, with no
 * qualifier, immediately above fee-inclusive rows.
 *
 * ## Why the two numbers are not made equal
 *
 * There is no honest way to do it. Showing ₦4,400 as the charge hides a fee the customer really
 * paid; showing ₦4,600 as the package price misstates what the package costs. So each figure is
 * labelled instead: the total leads, because that is the money leaving the wallet, and the caption
 * names the two parts it is made of.
 *
 * ## Why the wording is "Expected" and not a promise
 *
 * `subscriptions.amount` can drift from the live package price. For cable and data the engine
 * re-prices the package from the provider's catalogue on every cycle and **never writes the new base
 * back to the row** — deliberately, see the api-server's `subscriptions/pricing.ts` — so the stored
 * amount is last cycle's base, not necessarily next cycle's. The convenience fee is read live from
 * `bank_controls` too and an operator can change it. The figure is therefore the charge to expect,
 * described as such, rather than a quote.
 *
 * ## The fallbacks
 *
 * An older server sends neither field, and a fee of zero means the server omits both. Both cases
 * produce today's behaviour exactly: the stored amount, alone, with no caption — never an empty
 * caption line and never a duplicated figure. Anything unparseable falls back the same way, because
 * the stored amount is a real number the customer can act on and a broken total is not.
 */
export function subscriptionChargeDisplay(
  sub: Pick<Subscription, 'amount' | 'displayConvenienceFee' | 'displayExpectedTotal'>,
  formatMoney: (amount: number) => string,
): SubscriptionChargeDisplay {
  const base = Number(sub.amount);
  const plain = { headline: formatMoney(base), caption: null };

  const fee = Number(sub.displayConvenienceFee);
  const total = Number(sub.displayExpectedTotal);

  // Every one of these has to hold, or the breakdown would explain the headline wrongly.
  if (sub.displayConvenienceFee == null || sub.displayExpectedTotal == null) return plain;
  if (!Number.isFinite(base) || base <= 0) return plain;
  if (!Number.isFinite(fee) || fee <= 0) return plain;
  if (!Number.isFinite(total) || total <= 0) return plain;

  return {
    headline: formatMoney(total),
    caption: `Expected: ${formatMoney(base)} package + ${formatMoney(fee)} fee`,
  };
}

/**
 * The title to put on a subscription row: the server's cleaned one when it sent one, else `name`.
 *
 * `name` is the fallback rather than a re-clean of it, because the server is the only side that
 * knows what it cleaned; re-running the mirror over an already-cleaned title is harmless (it is
 * idempotent) but pointless.
 */
export function subscriptionTitle(sub: Pick<Subscription, 'name' | 'displayTitle'>): string {
  const fromServer = String(sub.displayTitle ?? '').trim();
  if (fromServer) return fromServer;
  return sanitizeProductTitle(sub.name);
}

/**
 * The biller line for a subscription: the server's cleaned one when present, else derived locally.
 *
 * The local derivation is kept rather than deleted so that a rolled-back server, or an older
 * response still in the query cache, renders a correct line instead of nothing.
 */
export function subscriptionTargetLine(sub: {
  displayTarget?: string | null;
  billerKind?: string | null;
  billerParams?: unknown;
}): string | null {
  const fromServer = String(sub.displayTarget ?? '').trim();
  if (fromServer) return fromServer;
  return describeSubscriptionBiller(sub.billerKind, sub.billerParams);
}

export interface BillingAttempt {
  cycle: string;
  attempt: number;
  outcome: string;
  amount: string;
  at: string;
}

/*
 * Mirrors SUPPORTED_FREQUENCIES in api-server/src/subscriptions/policy.ts, shortest to longest.
 * `daily` and `yearly` are readable here — existing rows can carry them — but the auto-renew
 * toggle offers only the middle four, which are the ones a bill actually falls on.
 */
export const SUPPORTED_FREQUENCIES: SubscriptionFrequency[] = [
  'daily',
  'weekly',
  'every_2_weeks',
  'every_3_weeks',
  'monthly',
  'yearly',
];

export const FREQUENCY_LABELS: Record<SubscriptionFrequency, string> = {
  daily: 'Daily',
  weekly: 'Weekly',
  /*
   * "Every 2 weeks", not "Fortnightly". The identifier is spelled out for the same reason on the
   * server: a customer reading a subscription list should not have to know an unusual word, and
   * "triweekly" is genuinely ambiguous about whether it means three times a week.
   */
  every_2_weeks: 'Every 2 weeks',
  every_3_weeks: 'Every 3 weeks',
  monthly: 'Monthly',
  yearly: 'Yearly',
};

/** Server ceiling: the create handler rejects amounts over ₦1,000,000. */
export const MAX_SUBSCRIPTION_AMOUNT = 1_000_000;

/** The server's amount contract: digits with up to two decimal places. */
export const AMOUNT_PATTERN = /^\d+(\.\d{1,2})?$/;

export function frequencyLabel(frequency: string): string {
  return FREQUENCY_LABELS[frequency as SubscriptionFrequency] ?? capitalise(frequency);
}

function capitalise(s: string): string {
  const t = String(s ?? '').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : t;
}

export type SubscriptionTone = 'success' | 'warning' | 'destructive' | 'muted';

/**
 * Badge label + tone for a subscription.
 *
 * Prefers the lifecycle `status` column; falls back to `isActive` for older rows
 * that predate it (Active / Cancelled), which is exactly what the web card shows.
 */
export function subscriptionStatusPresentation(sub: Pick<Subscription, 'status' | 'isActive'>): {
  label: string;
  tone: SubscriptionTone;
} {
  switch (sub.status) {
    case 'ACTIVE':
      return { label: 'Active', tone: 'success' };
    case 'PAST_DUE':
      return { label: 'Past due', tone: 'warning' };
    /*
     * A CHOICE, so it is muted rather than destructive — the tone SUSPENDED carries.
     *
     * The two states both stop billing and differ in who decided. Suspended is the engine giving
     * up after dunning and is a problem to report; paused is the customer's own decision and must
     * not be dressed as a failure. Showing "Paused" in alarm-red is how somebody comes to believe
     * their own action broke something.
     */
    case 'PAUSED':
      return { label: 'Paused', tone: 'muted' };
    case 'SUSPENDED':
      return { label: 'Suspended', tone: 'destructive' };
    case 'CANCELLED':
      return { label: 'Cancelled', tone: 'muted' };
    default:
      return sub.isActive
        ? { label: 'Active', tone: 'success' }
        : { label: 'Cancelled', tone: 'muted' };
  }
}

/** A subscription can be cancelled while it is still doing something. */
export function canCancel(sub: Pick<Subscription, 'status' | 'isActive'>): boolean {
  if (sub.status) return sub.status !== 'CANCELLED';
  return sub.isActive;
}

/**
 * A stopped-but-intact subscription can be restarted. Mirrors `RESUMABLE_STATUSES` on the server,
 * which 409s for anything else.
 *
 * This used to be `status === 'SUSPENDED'` only, and combined with the toggle below calling CANCEL
 * for its off position it made stopping a subscription a one-way door: a customer who meant "skip a
 * month" cancelled it, and could not turn it back on because a cancelled row is not suspended. They
 * had to create a new subscription and pay a fresh first cycle.
 */
export function canResume(sub: Pick<Subscription, 'status'>): boolean {
  return sub.status === 'SUSPENDED' || sub.status === 'PAUSED';
}

/**
 * Only something currently billing can be paused. Mirrors `PAUSABLE_STATUSES` on the server.
 *
 * `PAST_DUE` counts: a subscription mid-dunning is still trying to charge, and pausing it is a
 * perfectly reasonable response to "I cannot afford this right now" — arguably the most useful
 * moment for the control to work.
 */
export function canPause(sub: Pick<Subscription, 'status' | 'isActive'>): boolean {
  if (sub.status) return sub.status === 'ACTIVE' || sub.status === 'PAST_DUE';
  // Older rows with no lifecycle column: active means billing, so it can be paused.
  return sub.isActive;
}

/**
 * Where a subscription is actually set up.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this replaces
 *
 * A free-text form. `SubscriptionDraft`, `validateSubscriptionDraft`, `buildCreatePayload` and
 * `datePresetOptions` all served one modal whose first field was a `TextInput` placeholdered
 * "Netflix, Spotify, rent…", followed by an amount, a frequency and a start date.
 *
 * Nothing it produced could be paid. `buildCreatePayload` emitted exactly
 * `{name, amount, frequency, nextPaymentDate}` and no biller fields, so every subscription made
 * through it had `billerKind = null` — and a subscription with no biller debits the wallet with no
 * counterparty and vends nothing. PulsePay cannot pay Netflix and does not pay anybody's landlord.
 * The form was a machine for taking money every month and buying nothing with it.
 *
 * ## Why this is a router and not a bigger form
 *
 * The brief's flow is provider → package → account number → schedule. Those screens already exist,
 * one per biller, and they are the audited ones: they carry the live catalogue, the authoritative
 * price, the customer-name lookup for meters and smartcards, the PIN step-up and the fraud
 * controls. Each already ends in an auto-renew toggle whose frequency is the schedule.
 *
 * So the correct creation surface for a recurring bill is the bill screen. Rebuilding four provider
 * pickers and four package catalogues inside this screen would be a second, unaudited way to
 * describe the same purchase — and the second one always drifts. This offers the choice and hands
 * over.
 */
export interface SubscriptionSetupRoute {
  kind: SubscriptionBillerKind;
  label: string;
  /** What the customer will be asked for there, so the choice is not a guess. */
  detail: string;
  /** A Feather icon name, matching the tile that biller already uses on Home. */
  icon: string;
  route: string;
}

/**
 * The billers PulsePay can pay on a SCHEDULE.
 *
 * Exactly `SUBSCRIPTION_BILLER_KINDS` on the server (subscriptions/billerTarget.ts). An extra entry
 * here would offer a recurring payment the create route refuses; a missing one hides a product that
 * works.
 *
 * ── AIRTIME AND DATA ARE GONE, ON INSTRUCTION ───────────────────────────────
 *
 * Both remain fully payable on demand; only the standing-instruction form was withdrawn. A data plan
 * id is a perishable reference that can be withdrawn from sale between renewals, and airtime has no
 * expiry to protect against — so neither had a consequence for missing a payment, which is the whole
 * point of a schedule. Electricity and cable do: the power goes off, the bouquet lapses.
 */
export const SUBSCRIPTION_SETUP_ROUTES: readonly SubscriptionSetupRoute[] = [
  {
    kind: 'cable',
    label: 'Cable TV',
    detail: 'Keep a DStv, GOtv or StarTimes bouquet active',
    icon: 'tv',
    route: '/cable',
  },
  {
    kind: 'electricity',
    label: 'Electricity',
    detail: 'Send a set amount to the same meter',
    icon: 'zap',
    route: '/electricity',
  },
];

/**
 * Where to send a customer who wants to change an existing subscription's plan or amount.
 *
 * There is no edit endpoint — a subscription carries a mandate with a ceiling the customer
 * authorised, and silently re-pointing it at a different plan would spend that authority on
 * something they never saw. So the honest answer is "cancel this one and set up the new one",
 * which is what the detail screen offers.
 */
export function setupRouteFor(kind: string | null | undefined): SubscriptionSetupRoute | null {
  const key = String(kind ?? '').trim().toLowerCase();
  return SUBSCRIPTION_SETUP_ROUTES.find((r) => r.kind === key) ?? null;
}

export function attemptOutcomeLabel(outcome: string): string {
  const map: Record<string, string> = {
    CHARGED: 'Charged',
    INSUFFICIENT_FUNDS: 'Insufficient funds',
    FAILED: 'Failed',
    RETRY_SCHEDULED: 'Retry scheduled',
    SUSPENDED: 'Suspended',
    SKIPPED: 'Skipped',
  };
  return map[outcome] ?? capitalise(outcome.replace(/_/g, ' '));
}

/** Whether a billing attempt succeeded (drives its colour). */
export function attemptSucceeded(outcome: string): boolean {
  return String(outcome).toUpperCase() === 'CHARGED';
}

/**
 * The second line of a billing-history row: what happened, and when.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What it used to say
 *
 * `attempt {a.attempt} · {formatDate(a.at)}` — so a customer read **"attempt 1 · 9 Sept 2026"** on
 * their own billing history. `attempt` is the engine's retry counter: it exists so the dunning
 * ladder knows how many times it has tried, and it is meaningless to the person reading it. "attempt
 * 1" also reads faintly like something went wrong, on the row for a payment that succeeded first
 * time.
 *
 * ## What replaces it, and why not just "Successful"
 *
 * The outcome plus the date. The outcome is the fact the row is reporting, and it must be the REAL
 * one: a failed or pending attempt worded as successful would tell a customer their bill was paid
 * when it was not, which is a far worse defect than the counter ever was. So this reads the same
 * `outcome` the icon and the colour are already derived from, and every non-charged outcome gets
 * honest wording of its own.
 *
 * The retry number is not lost, merely not put in front of the customer: the detail screen already
 * shows a "Retries" row for a subscription that has any, which is the same information in a form
 * somebody can act on.
 *
 * Takes the date formatter as an argument so this stays pure and testable. Callers pass
 * `formatReadableDate`, which gives "9 Sep 2026" — the same shape as every other date in the app.
 */
export function attemptRowMeta(
  attempt: Pick<BillingAttempt, 'outcome' | 'at'>,
  formatWhen: (at: string) => string,
): string {
  const when = formatWhen(attempt.at);
  const outcome = attemptRowOutcome(attempt.outcome);
  return when ? `${outcome} · ${when}` : outcome;
}

/**
 * How one outcome reads on a customer's billing history.
 *
 * Every branch is a plain statement of what happened to the money, and none of them may be read as
 * "paid" unless it was. `attemptOutcomeLabel` above is the SHORT form used as the row's title;
 * these are the sentences-in-miniature used on the line underneath, where "Charged" alone would be
 * ambiguous about whether the charge landed.
 *
 * An unrecognised outcome falls back to the shared label rather than to a guess. A new engine
 * outcome must not silently render as a success — and `attemptOutcomeLabel` humanises the enum, so
 * the floor is readable rather than raw.
 */
function attemptRowOutcome(outcome: string): string {
  switch (String(outcome).toUpperCase()) {
    case 'CHARGED':
      return 'Successful';
    case 'INSUFFICIENT_FUNDS':
      // Names the cause, because it is the one the customer can do something about.
      return 'Not paid — not enough funds';
    case 'RETRY_SCHEDULED':
      return "Didn't go through — we'll try again";
    case 'FAILED':
      return "Didn't go through";
    case 'SUSPENDED':
      return 'Billing stopped after repeated failures';
    case 'SKIPPED':
      // Not a failure, and must not read as one: nothing was attempted and nothing was owed.
      return 'Skipped — nothing was charged';
    default:
      return attemptOutcomeLabel(outcome);
  }
}


/*
 * ─── Biller targets ─────────────────────────────────────────────────────────
 *
 * A subscription optionally carries `billerKind` + `billerParams` — what it actually buys.
 * Absent means "debit only", which is the right shape for a standing commitment like rent
 * that the customer only wants tracked.
 *
 * These helpers turn that stored target into something displayable. They deliberately do NOT
 * re-implement the server's `resolveBillerTarget`: whether a target is chargeable is a
 * server decision, and a second client-side validator with its own idea of "valid" is how a
 * screen ends up disagreeing with the biller about a customer's money. These only describe.
 */

/**
 * The bill kinds a subscription can HOLD.
 *
 * Deliberately wider than `SUBSCRIPTION_SETUP_ROUTES`, which no longer offers airtime or data.
 *
 * Subscriptions created before that withdrawal still exist, and this type is what lets a screen
 * describe one: `subscriptionBrandMark` and `describeBillerTarget` below still handle both, so an
 * existing airtime schedule renders with its network mark and a readable target rather than as an
 * unknown row a customer cannot identify well enough to cancel.
 *
 * Same split as elsewhere in this codebase: what may be CREATED is narrower than what may be READ.
 * Narrowing this too would make a customer's own standing instruction unreadable in the one screen
 * that can stop it.
 */
export type SubscriptionBillerKind = 'airtime' | 'data' | 'cable' | 'electricity';

/** As stored on the subscription. Every field optional — it comes back from a jsonb column. */
export interface SubscriptionBillerParams {
  network?: string | null;
  phoneNumber?: string | null;
  planId?: string | null;
  provider?: string | null;
  planName?: string | null;
  smartcardNumber?: string | null;
  meterNumber?: string | null;
  meterType?: string | null;
  itemId?: string | null;
}

/**
 * Which brand mark to draw for a subscription, or null when there is nothing to draw.
 *
 * Returns the `id`/`kind` pair `ProviderMark` expects. Null rather than a placeholder for a
 * subscription with no biller: a generic icon on "Rent" would imply we are paying someone
 * specific, and `ProviderMark` given an unknown id draws a tile for a brand that does not
 * exist.
 */
export function subscriptionBrandMark(
  billerKind: string | null | undefined,
  billerParams: unknown,
): { id: string; kind: 'network' | 'cable' | 'disco' } | null {
  const p =
    billerParams && typeof billerParams === 'object' && !Array.isArray(billerParams)
      ? (billerParams as SubscriptionBillerParams)
      : {};

  switch (billerKind) {
    case 'airtime':
    case 'data': {
      const network = String(p.network ?? '').trim();
      return network ? { id: network, kind: 'network' } : null;
    }
    case 'cable': {
      const provider = String(p.provider ?? '').trim();
      return provider ? { id: provider, kind: 'cable' } : null;
    }
    case 'electricity': {
      const disco = String(p.provider ?? '').trim();
      return disco ? { id: disco, kind: 'disco' } : null;
    }
    default:
      return null;
  }
}

/**
 * One line saying what a renewal buys — "DStv Padi · Smartcard 2488 6242 55".
 *
 * Derived from the target, not from `name`, because the name is whatever the customer typed
 * and this has to describe what will really happen to their money. Returns null when there
 * is no biller, so the caller renders nothing instead of an empty line.
 *
 * ## What was wrong with it
 *
 * The cable branch rendered `s(p.planName)` — the PROVIDER'S SLUG — so a customer read
 * "DSTV dstv-padi-n4-400 on 2488624255": the brand shouted, a machine identifier, and a bare
 * ten-digit run. Electricity printed the meter number the same way. Both are now cleaned by
 * `sanitizeProductTitle` / `formatCustomerIdentifier` below, which mirror the server's
 * `bills/productTitle.ts` exactly — mirrored rather than shared for the same reason the brand
 * mark is: there is no shared runtime package between the two apps.
 *
 * ## The slug is still the slug
 *
 * Nothing here writes anything. `billerParams.planName` is a lookup key the server rebuilds
 * `productKey` from on every renewal, and it is only ever READ here, never edited and never sent
 * back. Callers should prefer the server's `displayTarget` when the response carries one and fall
 * back to this — so an older app build and a rolled-back server both still render correctly.
 */
export function describeSubscriptionBiller(
  billerKind: string | null | undefined,
  billerParams: unknown,
): string | null {
  const p =
    billerParams && typeof billerParams === 'object' && !Array.isArray(billerParams)
      ? (billerParams as SubscriptionBillerParams)
      : {};
  const s = (v: unknown) => String(v ?? '').trim();

  switch (billerKind) {
    case 'airtime': {
      const phone = s(p.phoneNumber);
      if (!phone) return null;
      return `${s(p.network) || 'Airtime'} airtime to ${formatNgPhone(phone) || phone}`;
    }
    case 'data': {
      const phone = s(p.phoneNumber);
      if (!phone) return null;
      return `${s(p.network) || 'Data'} data to ${formatNgPhone(phone) || phone}`;
    }
    case 'cable': {
      const card = s(p.smartcardNumber);
      if (!card) return null;
      // `dstv` + `dstv-padi-n4-400` → `DStv Padi`. The brand is no longer doubled or shouted.
      const title = sanitizeProductTitle(`${s(p.provider)} ${s(p.planName)}`.trim());
      return joinTargetLine(title, formatCustomerIdentifier('cable', card));
    }
    case 'electricity': {
      const meter = s(p.meterNumber);
      if (!meter) return null;
      const type = s(p.meterType);
      const title = sanitizeProductTitle(
        `${s(p.provider)} electricity${type ? ` (${type})` : ''}`.trim(),
      );
      return joinTargetLine(title, formatCustomerIdentifier('electricity', meter));
    }
    default:
      return null;
  }
}

/** Never leaves a stranded separator when only one half of the line exists. */
function joinTargetLine(title: string, identifier: string): string | null {
  if (title && identifier) return `${title} · ${identifier}`;
  return title || identifier || null;
}

/*
 * ─── Display-only title cleaning ────────────────────────────────────────────────
 *
 * A mirror of the api-server's `src/bills/productTitle.ts`. Read its docblock for the full
 * reasoning; the short version is that three write paths put machine text in front of customers
 * ("DStv DStv Padi", "DSTV (dstv-padi-n4-400) for IUC: 2488624255", a bare meter number), the
 * slug in the middle of it is a LOAD-BEARING lookup key that must not be rewritten, and so the
 * cleaning happens on the way to the screen and nowhere else.
 *
 * Duplicated rather than imported because there is no shared runtime package between the mobile
 * app and the api-server — the same reason `lib/customerFacing.ts` mirrors
 * `transactions/customerFacing.ts`. `lib/__tests__/productTitle.test.ts` pins the two to the same
 * behaviour with the same cases.
 *
 * Exported rather than module-private (as `formatNgPhone` below is) precisely so that pinning is
 * possible: an untested mirror is a mirror that drifts.
 */

/**
 * Brands whose canonical casing is not what title-casing produces. Applied ONLY to a token
 * recovered from a slug, where slugification already threw the original casing away.
 */
const BRAND_CASING: Record<string, string> = {
  dstv: 'DStv',
  gotv: 'GOtv',
  startimes: 'StarTimes',
  showmax: 'Showmax',
  netflix: 'Netflix',
  mtn: 'MTN',
  glo: 'Glo',
  airtel: 'Airtel',
  smile: 'Smile',
  spectranet: 'Spectranet',
  tv: 'TV',
  hd: 'HD',
  sd: 'SD',
};

const IDENTIFIER_LABELS: Record<string, string> = {
  cable: 'Smartcard',
  tv: 'Smartcard',
  electricity: 'Meter',
  airtime: 'Phone',
  data: 'Phone',
};

/**
 * A whole token that is a provider slug: at least one hyphen, and no capitals. The absence of
 * capitals is the discriminator — anything with a capital in it was written for a human.
 */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

/** A trailing slug segment that encodes the PRICE rather than the product: `n4`, `400`. */
const PRICEISH_SEGMENT = /^(?:n\d[\d.,]*|\d[\d.,]*)$/i;

/** The identifier clause a write path appended to a title. Anchored to the end, always. */
const IDENTIFIER_CLAUSES = [
  /\s*[·|,-]?\s*\bfor\s+(?:iuc|smart\s?card|smartcard|meter|account|customer)\s*(?:number|no\.?|#)?\s*:?\s*[\d\s-]{4,}\s*$/i,
  /\s*[·|,-]?\s*\b(?:iuc|smart\s?card|smartcard|meter|account)\s*(?:number|no\.?|#)?\s*:\s*[\d\s-]{4,}\s*$/i,
  /\s*[·|,-]?\s*\bon\s+[\d][\d\s-]{5,}\s*$/i,
  /\s*\(\s*(?:iuc|smart\s?card|smartcard|meter|account)\s*:?\s*[\d\s-]{4,}\s*\)\s*$/i,
];

const asText = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

function tidyTitle(s: string): string {
  return s
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([·,;:])/g, '$1')
    .replace(/^[\s·|,;:—-]+/, '')
    .replace(/[\s·|,;:—-]+$/, '')
    .trim();
}

function caseBrand(segment: string): string {
  const known = BRAND_CASING[segment.toLowerCase()];
  if (known) return known;
  if (/\d/.test(segment)) return segment.toUpperCase();
  return segment.charAt(0).toUpperCase() + segment.slice(1);
}

/** `dstv-padi-n4-400` → `DStv Padi`. '' when nothing survives, so the caller can keep the slug. */
function humaniseSlug(slug: string): string {
  const segments = slug.split('-').filter(Boolean);
  let end = segments.length;
  while (end > 1 && PRICEISH_SEGMENT.test(segments[end - 1]!)) end -= 1;
  const kept = segments.slice(0, end);
  if (kept.length === 0) return '';
  return kept.map(caseBrand).join(' ');
}

/**
 * `DStv DStv Padi` → `DStv Padi`. Only ADJACENT, case-insensitively EQUAL tokens collapse, and the
 * LATER one is kept (it belongs to the product label; the earlier one is the bolted-on prefix), so
 * `GOTV GOtv Jinja` becomes `GOtv Jinja`. A single leading brand is never stripped.
 */
function collapseRepeatedBrand(s: string): string {
  const tokens = s.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const next = tokens[i + 1];
    if (next && tokens[i]!.toLowerCase() === next.toLowerCase()) continue;
    out.push(tokens[i]!);
  }
  return out.join(' ');
}

/**
 * A bill/subscription title, cleaned for display. Total: never throws, and a title matching none
 * of the rules comes back trimmed and otherwise byte-identical.
 */
export function sanitizeProductTitle(raw: unknown): string {
  const original = asText(raw).trim();
  if (!original) return '';

  let s = original;
  for (const clause of IDENTIFIER_CLAUSES) s = s.replace(clause, '');

  s = s.replace(/\(\s*([a-z0-9]+(?:-[a-z0-9]+)+)\s*\)/g, (whole, slug: string) => {
    const human = humaniseSlug(slug);
    return human || whole;
  });

  s = s
    .split(/\s+/)
    .map((token) => (SLUG.test(token) ? humaniseSlug(token) || token : token))
    .join(' ');

  s = collapseRepeatedBrand(s);

  // A title that is nothing but a shouted parenthetical — the reported "(FUNDING)" — is an
  // internal channel name. Scoped hard to a single all-caps word.
  const shouted = /^\(\s*([A-Z][A-Z_]*)\s*\)$/.exec(s.trim());
  if (shouted) {
    const word = shouted[1]!.replace(/_/g, ' ').toLowerCase();
    s = word.charAt(0).toUpperCase() + word.slice(1);
  }

  s = tidyTitle(s);
  // The floor: a title that cannot be cleaned must survive intact rather than render blank.
  return s || original;
}

/**
 * Digits grouped in fours: `2488624255` → `2488 6242 55`.
 *
 * NOT masked and NOT truncated — this is the customer's own smartcard or meter on the customer's
 * own screen, and a masked number cannot be compared with the one printed on the meter, which is
 * the only reason anybody reads it.
 */
export function groupIdentifierDigits(raw: unknown): string {
  const d = asText(raw).replace(/\D/g, '');
  if (!d) return '';
  return d.replace(/(.{4})/g, '$1 ').trim();
}

/**
 * The customer identifier as labelled metadata: `Smartcard 2488 6242 55`, `Meter 0121 5678 90`.
 *
 * An unknown kind yields the grouped digits with no label rather than a guessed one, and a value
 * carrying any letter is passed through EXACTLY as written — grouping it would keep the digits and
 * silently drop the letters, and losing part of the number a customer is checking against their
 * bill is far worse than showing it ungrouped.
 */
export function formatCustomerIdentifier(kind: unknown, raw: unknown): string {
  const value = asText(raw).trim();
  if (!value) return '';
  const label = IDENTIFIER_LABELS[asText(kind).trim().toLowerCase()] ?? '';
  const shown = /^[\d\s.-]+$/.test(value) ? groupIdentifierDigits(value) || value : value;
  return label ? `${label} ${shown}` : shown;
}

/**
 * Nigerian mobile numbers, grouped for reading aloud: 0803 123 4567.
 *
 * Local to this module rather than imported from `recentRecipients`, because that module
 * pulls in transaction parsing this one does not need. Returns '' for anything that is not
 * eleven digits so the caller can fall back to the raw value.
 */
function formatNgPhone(raw: string): string {
  const d = raw.replace(/\D/g, '');
  if (d.length !== 11) return '';
  return `${d.slice(0, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
}
