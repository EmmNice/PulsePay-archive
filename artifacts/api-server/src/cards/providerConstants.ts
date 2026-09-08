/**
 * Card values that are the ISSUER'S, not ours.
 *
 * ## Why this module exists at all
 *
 * PulsePay has good machinery for operator-configurable values: `card_settings` behind
 * `validateFxSetting`, `bank_controls`, `risk/thresholds.ts`, the tier limits in `limits.ts`. All of
 * it exists so that a commercial decision is an admin edit rather than a deploy.
 *
 * None of it should ever be applied to the values in this file, and the distinction is easy to lose
 * because both kinds look identical in source — a named constant holding a number.
 *
 *   A POLICY value is ours to choose. A fee, a spread, a daily ceiling, how many declines trigger a
 *   freeze. Any value in the allowed range is a decision somebody is entitled to make, so it belongs
 *   in configuration and the only question is whether the range is sane.
 *
 *   A PROVIDER FACT is not ours to choose. It describes what an external system will accept. There
 *   is no range of valid choices — there is one correct value and every other value is wrong.
 *
 * Making a provider fact admin-editable is therefore worse than leaving it hardcoded. It presents a
 * field an operator is invited to change, and every change makes the product refuse work the issuer
 * would have accepted, or attempt work the issuer will reject. The failure surfaces as a customer's
 * payment failing for a reason nobody can find in our own code, because the number in our
 * configuration is exactly what the operator set it to.
 *
 * ## The rule
 *
 * Anything in this file MUST NOT become a `card_settings` key, a `bank_controls` key or an admin
 * form field. `__tests__/providerConstants.test.ts` asserts that, so the rule outlives this comment.
 *
 * When one of these values changes it is because the PROVIDER changed it, and the correct response
 * is a code change with the new evidence recorded next to it — same as the evidence below.
 */

/**
 * The minimum a customer may move OFF a USD card, in dollars.
 *
 * ## Evidence
 *
 * Swerv's own floor, learned from a live refusal rather than from a document: two $0.50 attempts
 * came back `withdrawFromVirtualCard: minimum withdrawal amount is 1 USD`.
 *
 * ## Why it is enforced locally as well as by the provider
 *
 * A request we already know will be refused should not become a provider call and a FAILED ledger
 * row. The customer gets a clear sentence instead of a relayed internal error, and the card's
 * transaction history is not littered with failures that were predictable.
 *
 * ## Why it is not admin-editable
 *
 * Set it lower and every withdrawal between the configured floor and $1 reaches Swerv and is
 * refused — the customer is told their withdrawal failed for no reason they can act on. Set it
 * higher and PulsePay refuses withdrawals the issuer would have honoured. Neither is a decision an
 * operator is in a position to make correctly, because the correct value is a fact about Swerv.
 *
 * Read by the withdrawal preview, the withdrawal route and both clients, so all four quote one
 * number. It was declared inside `registerRoutes` as a local `const`, which made it invisible to
 * anything outside that function and gave the rule no place to be documented or enforced.
 */
export const CARD_WITHDRAWAL_MINIMUM_USD = 1;

/**
 * Every provider fact in this module, by name.
 *
 * Exported so the test can assert the whole set against the admin-configurable key lists without
 * being told about each new constant by hand — a registry somebody has to remember to update is a
 * registry that goes stale, and the value being protected here is exactly the kind that gets added
 * without ceremony.
 */
export const CARD_PROVIDER_CONSTANTS = {
  CARD_WITHDRAWAL_MINIMUM_USD,
} as const;
