export type SubscriptionFrequency =
  | 'daily'
  | 'weekly'
  | 'every_2_weeks'
  | 'every_3_weeks'
  | 'monthly'
  | 'yearly';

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
  displayTitle?: string | null;
  displayTarget?: string | null;
  displayConvenienceFee?: string | null;
  displayExpectedTotal?: string | null;
}

export interface SubscriptionChargeDisplay {
  headline: string;
  caption: string | null;
}

export function subscriptionChargeDisplay(
  sub: Pick<Subscription, 'amount' | 'displayConvenienceFee' | 'displayExpectedTotal'>,
  formatMoney: (amount: number) => string,
): SubscriptionChargeDisplay {
  const base = Number(sub.amount);
  const plain = { headline: formatMoney(base), caption: null };

  const fee = Number(sub.displayConvenienceFee);
  const total = Number(sub.displayExpectedTotal);

  if (sub.displayConvenienceFee == null || sub.displayExpectedTotal == null) return plain;
  if (!Number.isFinite(base) || base <= 0) return plain;
  if (!Number.isFinite(fee) || fee <= 0) return plain;
  if (!Number.isFinite(total) || total <= 0) return plain;

  return {
    headline: formatMoney(total),
    caption: `Expected: ${formatMoney(base)} package + ${formatMoney(fee)} fee`,
  };
}

export function subscriptionTitle(sub: Pick<Subscription, 'name' | 'displayTitle'>): string {
  const fromServer = String(sub.displayTitle ?? '').trim();
  if (fromServer) return fromServer;
  return sanitizeProductTitle(sub.name);
}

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
  every_2_weeks: 'Every 2 weeks',
  every_3_weeks: 'Every 3 weeks',
  monthly: 'Monthly',
  yearly: 'Yearly',
};

export const MAX_SUBSCRIPTION_AMOUNT = 1_000_000;

export const AMOUNT_PATTERN = /^\d+(\.\d{1,2})?$/;

export function frequencyLabel(frequency: string): string {
  return FREQUENCY_LABELS[frequency as SubscriptionFrequency] ?? capitalise(frequency);
}

function capitalise(s: string): string {
  const t = String(s ?? '').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : t;
}

export type SubscriptionTone = 'success' | 'warning' | 'destructive' | 'muted';

export function subscriptionStatusPresentation(sub: Pick<Subscription, 'status' | 'isActive'>): {
  label: string;
  tone: SubscriptionTone;
} {
  switch (sub.status) {
    case 'ACTIVE':
      return { label: 'Active', tone: 'success' };
    case 'PAST_DUE':
      return { label: 'Past due', tone: 'warning' };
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

export function canCancel(sub: Pick<Subscription, 'status' | 'isActive'>): boolean {
  if (sub.status) return sub.status !== 'CANCELLED';
  return sub.isActive;
}

export function canResume(sub: Pick<Subscription, 'status'>): boolean {
  return sub.status === 'SUSPENDED' || sub.status === 'PAUSED';
}

export function canPause(sub: Pick<Subscription, 'status' | 'isActive'>): boolean {
  if (sub.status) return sub.status === 'ACTIVE' || sub.status === 'PAST_DUE';
  return sub.isActive;
}

export interface SubscriptionSetupRoute {
  kind: SubscriptionBillerKind;
  label: string;
  detail: string;
  icon: string;
  route: string;
}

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

export function attemptSucceeded(outcome: string): boolean {
  return String(outcome).toUpperCase() === 'CHARGED';
}

export function attemptRowMeta(
  attempt: Pick<BillingAttempt, 'outcome' | 'at'>,
  formatWhen: (at: string) => string,
): string {
  const when = formatWhen(attempt.at);
  const outcome = attemptRowOutcome(attempt.outcome);
  return when ? `${outcome} · ${when}` : outcome;
}

function attemptRowOutcome(outcome: string): string {
  switch (String(outcome).toUpperCase()) {
    case 'CHARGED':
      return 'Successful';
    case 'INSUFFICIENT_FUNDS':
      return 'Not paid — not enough funds';
    case 'RETRY_SCHEDULED':
      return "Didn't go through — we'll try again";
    case 'FAILED':
      return "Didn't go through";
    case 'SUSPENDED':
      return 'Billing stopped after repeated failures';
    case 'SKIPPED':
      return 'Skipped — nothing was charged';
    default:
      return attemptOutcomeLabel(outcome);
  }
}

export type SubscriptionBillerKind = 'airtime' | 'data' | 'cable' | 'electricity';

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

function joinTargetLine(title: string, identifier: string): string | null {
  if (title && identifier) return `${title} · ${identifier}`;
  return title || identifier || null;
}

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

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

const PRICEISH_SEGMENT = /^(?:n\d[\d.,]*|\d[\d.,]*)$/i;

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

function humaniseSlug(slug: string): string {
  const segments = slug.split('-').filter(Boolean);
  let end = segments.length;
  while (end > 1 && PRICEISH_SEGMENT.test(segments[end - 1]!)) end -= 1;
  const kept = segments.slice(0, end);
  if (kept.length === 0) return '';
  return kept.map(caseBrand).join(' ');
}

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

  const shouted = /^\(\s*([A-Z][A-Z_]*)\s*\)$/.exec(s.trim());
  if (shouted) {
    const word = shouted[1]!.replace(/_/g, ' ').toLowerCase();
    s = word.charAt(0).toUpperCase() + word.slice(1);
  }

  s = tidyTitle(s);
  return s || original;
}

export function groupIdentifierDigits(raw: unknown): string {
  const d = asText(raw).replace(/\D/g, '');
  if (!d) return '';
  return d.replace(/(.{4})/g, '$1 ').trim();
}

export function formatCustomerIdentifier(kind: unknown, raw: unknown): string {
  const value = asText(raw).trim();
  if (!value) return '';
  const label = IDENTIFIER_LABELS[asText(kind).trim().toLowerCase()] ?? '';
  const shown = /^[\d\s.-]+$/.test(value) ? groupIdentifierDigits(value) || value : value;
  return label ? `${label} ${shown}` : shown;
}

function formatNgPhone(raw: string): string {
  const d = raw.replace(/\D/g, '');
  if (d.length !== 11) return '';
  return `${d.slice(0, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
}
