/**
 * Read-time display fields for a subscription row.
 *
 * `GET /api/subscriptions` returned `storage.getSubscriptions(...)` verbatim — no serialiser at
 * all — so `name` reached both clients exactly as some write path left it. For cable and
 * electricity that meant `DStv DStv Padi`, and the biller line the clients derived themselves put
 * the provider's raw slug and a bare smartcard number in front of the customer.
 *
 * This is the subscriptions equivalent of what `withCounterparties` does for transactions: purely
 * ADDITIVE, computed on READ, and it never touches storage.
 *
 * ## What is NOT touched
 *
 * `billerParams.planName` (the slug), `itemId` and the `productKey` that `billerTarget.ts` rebuilds
 * as `provider:planName` on every renewal. Those drive 9PSB's `resolveBillerId` /
 * `resolveBillsItemId` and the VTpass `serviceID:variation_code` map, so they are echoed back
 * byte-identical. `name` is echoed back byte-identical too: it is what the customer typed, it is
 * what every existing client renders, and it is the value the edit form round-trips.
 *
 * A client reads `displayTitle ?? name`, so an older client that knows nothing about these fields
 * behaves exactly as it does today, and a newer client pointed at a rolled-back server falls back
 * to its own local derivation.
 */
import { formatCustomerIdentifier, sanitizeProductTitle } from "../bills/productTitle.js";
import type { FeeKind } from "../fees.js";
import type { SubscriptionBillerParams } from "./billerTarget.js";

/** The fields this serialiser reads. Structural, so a test needs no table. */
export interface SubscriptionDisplaySource {
  name?: string | null;
  billerKind?: string | null;
  billerParams?: unknown;
  /** The stored package price. READ ONLY here, and echoed back untouched. */
  amount?: string | number | null;
}

/** The keys added. Optional throughout: a row with nothing to say gains nothing. */
export interface SubscriptionDisplayFields {
  /** `name`, cleaned. Present only when it differs from `name`. */
  displayTitle?: string;
  /** What the renewal buys, cleaned — "DStv Padi · Smartcard 2488 6242 55". */
  displayTarget?: string;
}

/**
 * The charge fields — a DISPLAY breakdown of what a cycle is expected to cost.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The reported defect
 *
 * The subscription card showed ₦4,400.00 and the billing history directly underneath showed
 * ₦4,600.00. Both figures were real and neither was labelled:
 *
 *   ₦4,400  `subscriptions.amount` — the stored PACKAGE price.
 *   ₦4,600  what was actually debited: the package price plus the `vas_convenience_fees`
 *           convenience fee that `priceRecurringCharge` adds to every cable/electricity cycle.
 *
 * ## Why the two numbers are not being made equal
 *
 * Because there is no version of that which is honest. Showing ₦4,400 as the charge hides a ₦200
 * fee the customer genuinely paid; showing ₦4,600 as the package price misstates what the package
 * costs. The fix is to label each figure, so the card states the total and names the two parts it
 * is made of.
 *
 * ## Why this is an ESTIMATE, and named as one
 *
 * `subscriptions.amount` is not necessarily the base the next cycle will use. For cable and data,
 * `livePriceFor` re-prices the package from the provider's catalogue on every renewal and
 * **never writes the new base back** to the row — that is deliberate (see `pricing.ts`), and it
 * means the stored amount can legitimately drift from the live price between cycles. The
 * convenience fee is also read live from `bank_controls` and an operator can change it.
 *
 * So this describes the standing charge as it looks right now. It is not a quote and not a billing
 * decision: `livePriceFor` is deliberately NOT called (it makes provider requests, on a customer's
 * list request) and neither is `checkMandate` (whether a charge is permitted is decided at billing
 * time, by the engine, with the mandate ceiling in hand). The clients word it accordingly.
 *
 * ## The names
 *
 * Chosen so that neither can be mistaken for the stored amount by a reader who has never seen this
 * file: both carry the `display` prefix every field here uses, `Expected` says it is not a
 * settled figure, and neither is called `amount` or `total` alone.
 */
export interface SubscriptionChargeFields {
  /**
   * The convenience fee included in `displayExpectedTotal`, as a 2dp string.
   *
   * Omitted when there is no fee, which is the common case — airtime and data never carry one, and
   * an unconfigured cable/electricity biller does not either. Omitted rather than "0.00" so a
   * client can tell "no fee" from "a fee of nothing" without a comparison, and so the clients can
   * render a single unqualified figure with no empty caption underneath it.
   */
  displayConvenienceFee?: string;
  /**
   * Package price + convenience fee, as a 2dp string. What the customer should expect to be
   * debited for the next cycle.
   *
   * Omitted whenever the fee is, because without a fee it would be a duplicate of `amount` — and a
   * second copy of a money field is exactly the sort of thing that gets rendered instead of the
   * first one by mistake.
   */
  displayExpectedTotal?: string;
}

/** Looks a convenience fee up. Injected — see `withSubscriptionDisplayAndCharge`. */
export type ConvenienceFeeLookup = (
  kind: FeeKind,
  billerId: string | null,
) => Promise<number> | number;

const s = (v: unknown): string => String(v ?? "").trim();

function paramsOf(raw: unknown): SubscriptionBillerParams {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as SubscriptionBillerParams)
    : {};
}

/**
 * The identifier a given biller kind addresses, or '' when the kind has none stored.
 *
 * Mirrors `resolveBillerTarget`'s choice of `customerId` per kind WITHOUT re-implementing its
 * validation: whether a target is chargeable is a server-side billing decision made elsewhere, and
 * a second validator with its own idea of "valid" is how a screen ends up disagreeing with the
 * biller about a customer's money. This only describes.
 */
function identifierFor(kind: string, p: SubscriptionBillerParams): string {
  switch (kind) {
    case "cable":
      return s(p.smartcardNumber);
    case "electricity":
      return s(p.meterNumber);
    case "airtime":
    case "data":
      return s(p.phoneNumber);
    default:
      return "";
  }
}

/**
 * One line describing what a renewal buys, cleaned. '' when there is no biller to describe.
 *
 * Returns '' rather than a placeholder for a subscription with no target — a row named "Rent" is a
 * standing commitment the customer tracks, not a bill we pay, and inventing a biller line for it
 * would imply we are sending somebody's money somewhere.
 */
export function subscriptionDisplayTarget(row: SubscriptionDisplaySource): string {
  const kind = s(row.billerKind).toLowerCase();
  if (!kind) return "";
  const p = paramsOf(row.billerParams);

  const identifier = formatCustomerIdentifier(kind, identifierFor(kind, p));

  let title: string;
  switch (kind) {
    case "cable":
      // `dstv` + `dstv-padi-n4-400` → `DStv Padi`. The slug itself is left in billerParams.
      title = sanitizeProductTitle(`${s(p.provider)} ${s(p.planName)}`.trim());
      break;
    case "electricity": {
      const type = s(p.meterType);
      title = sanitizeProductTitle(
        `${s(p.provider)} electricity${type ? ` (${type})` : ""}`.trim(),
      );
      break;
    }
    case "airtime":
    case "data":
      title = sanitizeProductTitle(`${s(p.network)} ${kind}`.trim());
      break;
    default:
      return "";
  }

  if (title && identifier) return `${title} · ${identifier}`;
  return title || identifier;
}

/** The display fields for one row. Only the keys that carry something new. */
export function subscriptionDisplayFields(
  row: SubscriptionDisplaySource,
): SubscriptionDisplayFields {
  const out: SubscriptionDisplayFields = {};

  const name = s(row.name);
  const cleanName = sanitizeProductTitle(name);
  // Only when it actually differs, so an untouched name does not ship twice in the payload.
  if (cleanName && cleanName !== name) out.displayTitle = cleanName;

  const target = subscriptionDisplayTarget(row);
  if (target) out.displayTarget = target;

  return out;
}

/**
 * Which kinds carry an admin convenience fee, and null for the rest.
 *
 * Mirrors `feeKindFor` in `pricing.ts`, which is what the engine actually charges by — airtime and
 * data carry a discount rather than a fee. Mirrored rather than imported because importing
 * `pricing.ts` would pull the live catalogue and the mandate check into a read-time serialiser,
 * which is the whole thing this is careful not to do.
 */
export function subscriptionFeeKind(row: SubscriptionDisplaySource): FeeKind | null {
  const kind = s(row.billerKind).toLowerCase();
  if (kind === "cable") return "cable";
  if (kind === "electricity") return "electricity";
  return null;
}

/**
 * The biller id the fee is recorded against — `dstv`, `IKEJA`.
 *
 * Must be the SAME value the engine looks the fee up with, or the estimate would be a different
 * number from the charge. The engine uses `billerIdOf(target.productKey)`, and `productKey` is
 * built as `${provider}:${...}` for both fee-carrying kinds (`resolveBillerTarget`), so the id is
 * `billerParams.provider`. `feeForBiller` normalises case and separators, so the stored spelling
 * does not need to match the configured one.
 */
export function subscriptionFeeBillerId(row: SubscriptionDisplaySource): string {
  return s(paramsOf(row.billerParams).provider);
}

/** Naira, through kobo, so a total cannot carry a fractional kobo into the response. */
function money(naira: number): string {
  return (Math.round(naira * 100) / 100).toFixed(2);
}

/**
 * The charge breakdown for one row, given its fee. Pure, and empty when there is nothing to say.
 *
 * Empty for: a row with no fee-carrying biller, a fee of zero, a fee that is not a finite positive
 * number, and a stored amount that is not a usable positive number. That last case matters — a
 * corrupt amount is refused by the engine (`BILLING_OUTCOME.INVALID_AMOUNT`) and inventing a total
 * from it here would put a figure on screen for a charge that will never be made.
 */
export function subscriptionChargeFields(
  row: SubscriptionDisplaySource,
  fee: number,
): SubscriptionChargeFields {
  if (!subscriptionFeeKind(row)) return {};
  if (!Number.isFinite(fee) || fee <= 0) return {};

  const base = Number(row.amount);
  if (!Number.isFinite(base) || base <= 0) return {};

  return { displayConvenienceFee: money(fee), displayExpectedTotal: money(base + fee) };
}

/**
 * A page of subscription rows with the display fields attached.
 *
 * Total and non-throwing: this runs inside `res.json` and the subscriptions screen is the only
 * place a customer can STOP a recurring charge. A cosmetic helper must never be able to 500 it —
 * a page that renders slightly ugly titles is a blemish, a page that will not load is an
 * unstoppable standing instruction.
 */
export function withSubscriptionDisplay<T extends SubscriptionDisplaySource>(
  rows: readonly T[],
): (T & SubscriptionDisplayFields)[] {
  return rows.map((row) => {
    try {
      const extra = subscriptionDisplayFields(row);
      return Object.keys(extra).length ? { ...row, ...extra } : row;
    } catch (err: any) {
      console.warn(`[Subscriptions] display serialisation failed, serving raw row: ${err?.message}`);
      return row;
    }
  });
}


/**
 * The same page, plus the charge breakdown. What `GET /api/subscriptions` serves.
 *
 * ## Why the fee lookup is injected rather than imported
 *
 * `computeUtilityConvenienceFee` lives in `../fees.js`, which reaches `./controls` and therefore
 * `./db`. Importing it here would make this module — a pure, exhaustively-tested display helper —
 * unloadable without a database, and its own test suite imports it directly. Injection keeps the
 * arithmetic and the omission rules testable with no database at all, and puts the one real
 * dependency at the call site in `routes.ts`, where the request already has one.
 *
 * ## Why `withSubscriptionDisplay` above is left synchronous
 *
 * It has callers and a test suite that call it directly and read the array back. Making it async to
 * accommodate one added field would change the contract of everything that already works, for no
 * gain — so this composes on top of it instead.
 *
 * Total and non-throwing, for the same reason as the function it wraps: this is the only screen on
 * which a customer can STOP a recurring charge, and a page that will not load is an unstoppable
 * standing instruction. A fee lookup that rejects or a control table that is briefly unreadable
 * degrades to serving the row without the breakdown, which is exactly what an older server sent
 * and what both clients already fall back to.
 */
export async function withSubscriptionDisplayAndCharge<T extends SubscriptionDisplaySource>(
  rows: readonly T[],
  convenienceFeeFor: ConvenienceFeeLookup,
): Promise<(T & SubscriptionDisplayFields & SubscriptionChargeFields)[]> {
  const withDisplay = withSubscriptionDisplay(rows);

  /*
   * One lookup per distinct (kind, biller), not per row. `computeUtilityConvenienceFee` reads two
   * controls each time, and a customer with six DStv subscriptions should not cost twelve reads.
   */
  const cache = new Map<string, number>();

  const feeFor = async (row: SubscriptionDisplaySource): Promise<number> => {
    const kind = subscriptionFeeKind(row);
    if (!kind) return 0;
    const billerId = subscriptionFeeBillerId(row);
    const key = `${kind}:${billerId.toLowerCase()}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const fee = Number(await convenienceFeeFor(kind, billerId || null));
    const safe = Number.isFinite(fee) && fee > 0 ? fee : 0;
    cache.set(key, safe);
    return safe;
  };

  const out: (T & SubscriptionDisplayFields & SubscriptionChargeFields)[] = [];
  for (const row of withDisplay) {
    try {
      const charge = subscriptionChargeFields(row, await feeFor(row));
      out.push(Object.keys(charge).length ? { ...row, ...charge } : row);
    } catch (err: any) {
      console.warn(
        `[Subscriptions] charge serialisation failed, serving row without the breakdown: ${err?.message}`,
      );
      out.push(row);
    }
  }
  return out;
}
