/**
 * Swerv amount units — the one place the documentation's contradiction is encoded.
 *
 * ## The contradiction
 *
 * Swerv's own documentation says both things:
 *
 *   Create Card (`/api-reference/cards/create`):
 *     "amount is expressed in the currency's major unit. For example, 1000 means
 *      NGN 1,000, not 1,000 kobo."
 *
 *   Card overview (`/card/introduction`), for Fund Card and Withdraw from Card:
 *     "The amount to fund in the smallest currency unit."
 *
 *   Wallet samples in the docs annotate balances as "in the smallest currency
 *   unit".
 *
 * Those cannot both be true of the same API without a per-endpoint rule, and the
 * spec types every one of these fields as a bare `number`/`integer` with no unit
 * declared. For USD the difference is a factor of 100 — a $10 card funded as
 * 1000 minor units is $10, and as 1000 major units is $1,000.
 *
 * ## How this module treats it
 *
 * It refuses to spread the guess. Every conversion between PulsePay's major-unit
 * money and Swerv's wire amounts goes through `toWireAmount` / `fromWireAmount`,
 * so when Swerv confirms the rule there is exactly one file to change and a test
 * that pins the behaviour.
 *
 * The default follows the only *explicit, unambiguous* statement in the docs —
 * the Create Card page's "major unit" — because that page states it as a
 * correction ("not 1,000 kobo"), which reads as deliberate. `SWERV_AMOUNT_UNIT`
 * overrides it without a code change once the answer is known.
 *
 * ## Why this is not just "pick one and move on"
 *
 * PulsePay's ledger is the source of truth for customer money. A silent
 * hundred-fold unit error on a card balance read is the kind of defect that
 * reconciles to nothing and gets discovered by a customer. Reading a *balance* is
 * in scope for this integration even though moving money is not, so the
 * conversion has to exist and has to be honest about being provisional.
 */

/** Minor units per major unit, by currency. */
const MINOR_UNITS_PER_MAJOR: Record<string, number> = {
  USD: 100,
  NGN: 100,
};

const DEFAULT_MINOR_PER_MAJOR = 100;

export type SwervAmountUnit = "major" | "minor";

/**
 * Which unit Swerv's card amount fields use.
 *
 * Set `SWERV_AMOUNT_UNIT=minor` if Swerv confirms the fund/withdraw wording
 * applies to all card amounts. Anything other than `minor` resolves to `major`,
 * so a typo cannot silently switch a hundred-fold conversion on.
 */
export function swervAmountUnit(): SwervAmountUnit {
  return process.env.SWERV_AMOUNT_UNIT === "minor" ? "minor" : "major";
}

function minorPerMajor(currency: string): number {
  return MINOR_UNITS_PER_MAJOR[currency?.toUpperCase()] ?? DEFAULT_MINOR_PER_MAJOR;
}

/**
 * Convert PulsePay's major-unit amount (dollars) into what Swerv expects on the
 * wire.
 *
 * Rounds to a whole number of minor units when converting, because
 * `OpenapiFundCardRequest.amount` is typed `integer` in the spec. Rounding rather
 * than truncating avoids losing a cent to floating-point representation (e.g.
 * `10.15 * 100 === 1014.9999999999998`).
 */
export function toWireAmount(amountMajor: number, currency: string): number {
  assertFiniteAmount(amountMajor, "toWireAmount");
  if (swervAmountUnit() === "minor") {
    return Math.round(amountMajor * minorPerMajor(currency));
  }
  return amountMajor;
}

/**
 * Convert a Swerv wire amount into PulsePay's major-unit money.
 *
 * Returns `0` for null/undefined rather than throwing: a missing balance on a
 * card that is still being issued is normal, and the caller renders it as zero
 * until the provider reports one. An out-of-range *value*, on the other hand, is
 * a bug and throws.
 */
export function fromWireAmount(
  amountWire: number | null | undefined,
  currency: string,
): number {
  if (amountWire === null || amountWire === undefined) return 0;
  assertFiniteAmount(amountWire, "fromWireAmount");
  if (swervAmountUnit() === "minor") {
    // Round to 2dp so 1/100ths divide cleanly rather than carrying binary dust.
    return Math.round((amountWire / minorPerMajor(currency)) * 100) / 100;
  }
  return amountWire;
}

function assertFiniteAmount(value: unknown, fn: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(
      `[Swerv/${fn}] expected a finite number, received ${JSON.stringify(value)}. ` +
        `Refusing to convert a non-numeric amount — a NaN would propagate into the ledger.`,
    );
  }
}

/**
 * A one-line description of the active unit assumption, for the startup log and
 * the provider diagnostics endpoint. Surfacing it means an operator can see which
 * assumption a deployment is running under without reading this file.
 */
export function describeAmountUnit(): string {
  const unit = swervAmountUnit();
  return unit === "minor"
    ? "minor units (÷100 on read, ×100 on write) — set via SWERV_AMOUNT_UNIT=minor"
    : "major units (1:1, provisional default — see amounts.ts and confirm with Swerv)";
}
