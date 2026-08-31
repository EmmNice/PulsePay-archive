/**
 * Swerv amount units — a single, confirmed conversion point.
 *
 * ## Resolved
 *
 * Swerv confirmed on 2026-08-31 that card amounts are in the **smallest currency
 * unit**: $10.00 is `1000`. That is now the default, and the ambiguity below is kept
 * only as the record of why this module exists at all.
 *
 * ## The contradiction it resolves
 *
 * Swerv's documentation said both things:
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
 * **RESOLVED: Swerv confirmed the smallest currency unit (2026-08-31.)** So $10.00 is
 * sent as `1000`, and a balance of `1000` reads back as $10.00.
 *
 * `minor` is therefore the default. The override remains because this is a
 * hundred-fold conversion and the ability to correct it without a deploy is worth
 * keeping — but note the direction of the guard has flipped: only an explicit
 * `major` disables the conversion, so a typo cannot silently turn it off and start
 * sending amounts a hundred times too small.
 */
export function swervAmountUnit(): SwervAmountUnit {
  return process.env.SWERV_AMOUNT_UNIT === "major" ? "major" : "minor";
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
 * A one-line description of the active unit, for the startup log and the provider
 * diagnostics endpoint. Surfacing it means an operator can see which convention a
 * deployment is running under without reading this file.
 */
export function describeAmountUnit(): string {
  const unit = swervAmountUnit();
  return unit === "minor"
    ? "minor units (÷100 on read, ×100 on write) — Swerv-confirmed default"
    : "major units (1:1) — OVERRIDDEN via SWERV_AMOUNT_UNIT=major, contrary to Swerv's confirmation";
}
