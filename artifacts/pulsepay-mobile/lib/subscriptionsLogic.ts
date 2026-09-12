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
