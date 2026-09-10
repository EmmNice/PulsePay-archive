/**
 * Swerv amount units — a single, confirmed conversion point.
 *
 * ## Resolved, twice
 *
 * Swerv confirmed on 2026-08-31 that card amounts are in the **smallest currency
 * unit**: $10.00 is `1000`. They confirmed it again on 2026-09-05, when re-asked
 * specifically because their Create Card page still says the opposite. `minor` is the
 * default.
 *
 * ## The contradiction it resolves — which is STILL LIVE in their docs
 *
 * Kept in present tense deliberately. This is not a historical note: anyone who reads
 * Swerv's Create Card page today will find it contradicting this module, stated as an
 * explicit correction ("not 1,000 kobo") that reads as deliberate. It is the most
 * convincing wrong answer in the integration, and the vendor's written confirmation
 * overrides it. Do not flip the default on the strength of that page.
 *
 * Swerv's documentation says both things:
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
 * The default is `minor`, per the vendor's confirmation, and `SWERV_AMOUNT_UNIT=major`
 * is the only value that disables the conversion.
 *
 * The guard direction was inverted at the same time, and that matters more than the
 * default itself: it used to be `=== "minor" ? "minor" : "major"`, so a typo in the
 * variable name or value silently fell back to sending amounts a hundred times too
 * small. Now a typo is inert and lands on the confirmed behaviour, and only a
 * deliberate, correctly-spelled `major` can move off it.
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
 * **RESOLVED: Swerv confirmed the smallest currency unit — 2026-08-31, and again on
 * 2026-09-05.** So $10.00 is sent as `1000`, and a balance of `1000` reads back as $10.00.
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
 * Round a major-unit amount to the smallest unit the currency actually has.
 *
 * ## The ambiguity this removes
 *
 * `fromWireAmount` rounded in `minor` mode and NOT in `major` mode:
 *
 *     minor:  Math.round((wire / 100) * 100) / 100     ← 2dp, clean
 *     major:  return amountWire;                       ← whatever the provider sent
 *
 * Production runs `SWERV_AMOUNT_UNIT=major`, so the unrounded branch is the live one, and the
 * provider's own floating-point dust flowed straight through it. From the durable webhook inbox:
 *
 *     card.updated → "balance := 3.5199999999999996 USD"
 *     card.updated → "balance := 3.9299999999999997 USD"
 *
 * Those are `2.11 + 1.41` and `2.52 + 1.41` computed in binary floating point, by the provider.
 * PulsePay stored them into `numeric(10,2)`, which rounded them to 3.52 and 3.93 — so no balance
 * was ever wrong on disk. The exposure was everything that touched the value BEFORE the database:
 * a `balance >= amount` guard comparing 3.5199999999999996 against a customer asking for 3.52
 * refuses a legitimate full withdrawal, and any equality check on money is simply unreliable.
 *
 * ## Why round on the way OUT as well
 *
 * `toWireAmount` had the same asymmetry, and sending dust is worse than receiving it: the provider
 * has no `numeric` column to clean it up on, and an `integer`-typed field given `1014.9999999999998`
 * is a rejected request or a silently truncated amount.
 *
 * Two decimal places is not hardcoded here — it comes from `MINOR_UNITS_PER_MAJOR`, so a currency
 * with a different subdivision gets the right precision rather than an assumed one.
 */
function roundToCurrencyPrecision(amountMajor: number, currency: string): number {
  const per = minorPerMajor(currency);
  return Math.round(amountMajor * per) / per;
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
  /*
   * Rounded in major mode too. This returned `amountMajor` untouched, so a value carrying binary
   * dust — `10.15 * 100 / 100` style — was sent to the provider as-is. See
   * `roundToCurrencyPrecision`.
   */
  return roundToCurrencyPrecision(amountMajor, currency);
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
    // 1/100ths divide cleanly rather than carrying binary dust.
    return roundToCurrencyPrecision(amountWire / minorPerMajor(currency), currency);
  }
  /*
   * Rounded in major mode too — this is the branch production actually runs, and it used to return
   * the provider's value untouched. See `roundToCurrencyPrecision` for the two real balances that
   * arrived as 3.5199999999999996 and 3.9299999999999997.
   */
  return roundToCurrencyPrecision(amountWire, currency);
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


/**
 * Read an amount whose unit the payload itself settles.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The observation this is built on
 *
 * Swerv's published `card.charges` sample carries `"amount": 0.3`.
 *
 * A minor-unit amount cannot be fractional. There is no such thing as three tenths of a cent — the
 * minor unit is the indivisible one, which is what makes `OpenapiFundCardRequest.amount` an
 * `integer` in their own spec. So a fractional value is not an ambiguity to weigh up, it is
 * PROOF that this particular field is expressed in major units.
 *
 * That is a different kind of statement from the one in the header of this file. The minor-unit rule
 * is a vendor confirmation about card amounts, given twice. This is an arithmetic fact about one
 * value, and where the two disagree the value wins — because if `0.3` were minor units,
 * `fromWireAmount` would divide it by a hundred and record a thirty-cent fee as $0.003, understating
 * a real cost by a factor of a hundred.
 *
 * ## What it deliberately does NOT do
 *
 * It does not guess about integers. `1` could be one cent or one dollar and nothing in the payload
 * settles it, so an integer keeps the confirmed minor-unit interpretation. The rule only fires where
 * the evidence is conclusive, which is the only way a heuristic on a money field is defensible.
 *
 * ## Why the raw value comes back with it
 *
 * The caller records `raw` alongside the interpretation. If Swerv later states that this field is
 * minor units after all — however implausible — the stored rows can be recomputed, because the
 * number Swerv actually sent was never thrown away. Losing the source value and keeping only a
 * converted one is what makes a unit error permanent.
 */
export interface ReadAmountResult {
  /** The amount in PulsePay's major units, ready for the ledger. */
  major: number;
  /** Exactly what Swerv sent, so a wrong interpretation stays correctable. */
  raw: number | null;
  /** Which reading was applied, and why. */
  unit: "major" | "minor";
  /**
   * True when the payload itself settled the unit rather than the configured default.
   *
   * Surfaced so the caller can say so in the record and, once, in the log — a heuristic that fires
   * silently is one nobody can audit.
   */
  inferred: boolean;
}

/**
 * Interpret a Swerv amount, letting a fractional value override the configured unit.
 *
 * Returns zero for an absent amount rather than throwing: a charge payload with no amount is a
 * malformed event to record and move past, not a reason to fail the delivery and have Swerv retry it
 * three times.
 */
export function readSwervAmount(
  amountWire: number | null | undefined,
  currency: string,
): ReadAmountResult {
  if (amountWire === null || amountWire === undefined) {
    return { major: 0, raw: null, unit: swervAmountUnit(), inferred: false };
  }
  assertFiniteAmount(amountWire, "readSwervAmount");

  /*
   * Fractional ⇒ major units, whatever the configured default says.
   *
   * `Number.isInteger` and not a tolerance check: the question is whether the value has a fractional
   * part at all, and `0.3` does. A value like `1000.0000001` from a float round-trip would also be
   * caught here and treated as major — which is the safe direction, because it is a hundred times
   * smaller than the alternative and cannot overstate a cost.
   */
  if (!Number.isInteger(amountWire)) {
    return {
      major: Math.round(amountWire * 100) / 100,
      raw: amountWire,
      unit: "major",
      inferred: true,
    };
  }

  return {
    major: fromWireAmount(amountWire, currency),
    raw: amountWire,
    unit: swervAmountUnit(),
    inferred: false,
  };
}
