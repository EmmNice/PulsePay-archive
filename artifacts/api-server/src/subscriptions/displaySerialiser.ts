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
import type { SubscriptionBillerParams } from "./billerTarget.js";

/** The fields this serialiser reads. Structural, so a test needs no table. */
export interface SubscriptionDisplaySource {
  name?: string | null;
  billerKind?: string | null;
  billerParams?: unknown;
}

/** The keys added. Optional throughout: a row with nothing to say gains nothing. */
export interface SubscriptionDisplayFields {
  /** `name`, cleaned. Present only when it differs from `name`. */
  displayTitle?: string;
  /** What the renewal buys, cleaned — "DStv Padi · Smartcard 2488 6242 55". */
  displayTarget?: string;
}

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
