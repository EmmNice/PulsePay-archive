/*
 * The brand tagline, defined once.
 *
 * It was three hand-typed copies — the headline on `Login.tsx`'s brand panel and the
 * small print at the foot of both `Login.tsx` and `Signup.tsx`. Same reasoning as
 * `RECEIPT_TAGLINE` and `TrustBadges`: a line repeated by hand is a line that gets
 * changed in two places out of three, and the auth pages sit side by side, so the
 * mismatch would be visible to anyone who signed out and signed up again.
 *
 * ## "Soft Life." is deliberate. Please do not "correct" it.
 *
 * It replaced "Seamless Life." on 2026-09-22, at the owner's choice, and the reason is
 * worth recording because the old line looks more "correct" to a spellchecker and to
 * anyone unfamiliar with the market:
 *
 *   1. **"Soft life" is live Nigerian parlance** for ease and comfort. It is what a
 *      Nigerian customer would actually say, which is the whole point — PulsePay is a
 *      Nigerian product and the footer reads "Built for Nigeria". "Seamless" is the
 *      house style of every fintech landing page in the world and belongs to none of
 *      them.
 *   2. **"Seamless" contradicted the product.** The Discipline Vault works by ADDING
 *      friction on purpose — funds stay locked until the customer releases them, "your
 *      willpower, backed by tech". Promising a frictionless life undersells the one
 *      feature the competition does not have.
 *
 * So if this reads like a mistake, it is not one. The register is informal by choice.
 * Changing it back to "Seamless" would be a regression in both voice and accuracy.
 */

/** First beat of the tagline. Rendered above `BRAND_TAGLINE_TAIL` in the brand panel. */
export const BRAND_TAGLINE_LEAD = "Smart Payments.";

/** Second beat. See the note above before editing this. */
export const BRAND_TAGLINE_TAIL = "Soft Life.";

/** The whole tagline on one line, for footers and small print. */
export const BRAND_TAGLINE = `${BRAND_TAGLINE_LEAD} ${BRAND_TAGLINE_TAIL}`;
