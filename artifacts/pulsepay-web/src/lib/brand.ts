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


/**
 * The platform statement printed at the foot of a receipt.
 *
 * ## Why it exists on this side too
 *
 * A customer can share the same transaction from the phone or from the web, and the person who
 * receives it gets ONE document — that is the standing rule for the two receipt renderers. Mobile's
 * receipt carried a platform line and this one carried none, so the web receipt simply ended after
 * "Keep the reference above…". Adding it here is what makes the two documents the same document.
 *
 * ## What it says, and what it deliberately does not
 *
 * PulsePay builds the payment layer; a licensed institution holds the money. Mobile's previous
 * wording said PulsePay makes everyday "banking" fast, which overstates what a startup building
 * interfaces on somebody else's licence actually does — and a receipt is the one artifact a customer
 * files as evidence and hands to a landlord or an employer, so it is the worst place to imply a
 * bank's protections attach to us.
 *
 * No scheme is named, so there is no deposit-insurance claim to correct later, and no provider is
 * named — `no-vendor-names-in-ui.test.ts` forbids that in rendered copy regardless.
 *
 * ## On "seamless", since it sits fifteen lines under a note about dropping it
 *
 * Supplied in the requested copy and kept verbatim. It does not reverse the tagline decision above:
 * that was about the three words under the wordmark, and `BRAND_TAGLINE_TAIL` is untouched. This is
 * body copy describing what a transfer feels like. Both can be true, and the distinction is recorded
 * here so nobody "fixes" one of them to match the other.
 *
 * Kept in step with `RECEIPT_PLATFORM_LINE` / `RECEIPT_PLATFORM_NOTE` in the mobile app's
 * `lib/receipt.ts`. Two packages, so the string cannot be imported across — which is exactly why it
 * is a named constant on each side rather than a literal inside a template.
 */
export const RECEIPT_PLATFORM_LINE = "PulsePay • Digital Payment Layer";

/** The paragraph under it, set smaller and quieter. See the note above before editing. */
export const RECEIPT_PLATFORM_NOTE =
  "We build smart payment interfaces and transaction infrastructure to make everyday money transfers instant, seamless, and reliable. Powered by licensed banking partners.";
