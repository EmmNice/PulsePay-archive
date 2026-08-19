/**
 * Which card issuer handles which currency.
 *
 * ## The decision (product, 2026-08-19)
 *
 * PulsePay is moving to a split issuer model: Allawee issues USD cards, 9PSB
 * issues NGN cards. Previously ALL cards, regardless of currency, went to a
 * single hardcoded `getAllawee()` in `card_provider_adapter.ts` — there was no
 * per-currency choice anywhere in the codebase.
 *
 * ## Why this is a flag, not an immediate hard switch
 *
 * 9PSB does not have a documented card-issuance API today. Every 9PSB doc in
 * this repo (docs/9psb-waas.postman.json, docs/9psb-tier2-lifecycle.md,
 * docs/9psb-bvn-verification-audit.md, etc.) covers wallets/NUBANs, BVN/NIN,
 * transfers and bills — never cards. `PsbAdapter`'s card methods all throw
 * `UnsupportedOperationError` (see payment/adapters/PsbAdapter.ts).
 *
 * Flipping NGN card routing to 9PSB unconditionally, today, would turn every
 * NGN card creation/fund/freeze/terminate call into a guaranteed failure —
 * including in local dev, where ALLOW_MOCK_CARDS lets a developer create a
 * fabricated NGN card through Allawee's mock path. `PsbAdapter` has no
 * equivalent mock path, so that dev workflow would break too.
 *
 * So the routing decision reads `NGN_CARDS_VIA_9PSB`:
 *   - unset / not "true" (the default): NGN cards keep going to Allawee,
 *     exactly as before this change. No behaviour changes for anyone until
 *     someone deliberately turns this on.
 *   - "true": NGN cards route to 9PSB instead. This is meant to be flipped
 *     ONCE `PsbAdapter`'s card methods are actually implemented against 9PSB's
 *     real card API — see docs/9psb-card-issuance-open-questions.md for what
 *     is needed from 9PSB before that implementation can start.
 *
 * USD always routes to Allawee — that half of the split was already true
 * today and is not changing.
 */
export function cardProviderNameFor(currency: "USD" | "NGN"): "allawee" | "psb" {
  if (currency === "USD") return "allawee";
  return process.env.NGN_CARDS_VIA_9PSB === "true" ? "psb" : "allawee";
}
