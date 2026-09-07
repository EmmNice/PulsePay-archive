/**
 * Which card issuer handles which currency — resolved from configuration.
 *
 * ## What changed, and why
 *
 * This module used to answer the question with vendor names in the code:
 *
 *   return process.env.NGN_CARDS_VIA_9PSB === "true" ? "psb" : "<one hardcoded vendor>";
 *
 * That worked for exactly one transition (the incumbent → 9PSB for NGN) and could not
 * express any other. Pointing NGN cards at a third issuer meant editing this
 * function, and a return type naming two vendors made even that a type change.
 *
 * Routing is now a capability lookup: NGN and USD card issuing are separate
 * capabilities, each configured independently, each resolving to any registered
 * provider. So this is a configuration change, not a code change:
 *
 *   PROVIDER_CARD_ISSUING_NGN=paystack
 *   PROVIDER_CARD_ISSUING_USD=swerv
 *
 * The core card system (`cards/lifecycle.ts`, `card_provider_adapter.ts`,
 * the card routes) never learns who the issuer is — it asks for "the issuer for
 * this card's currency" and calls the interface.
 *
 * ## Behaviour is unchanged by default
 *
 * `ProviderCapabilities` defaults both currencies to Swerv and still honours
 * the legacy `NGN_CARDS_VIA_9PSB=true` flag, so a deployment that sets none of
 * the new variables routes exactly as it did before.
 *
 * ## The 9PSB caveat still stands
 *
 * 9PSB has no documented card-issuance API, and every card method on
 * `PsbAdapter` throws `UnsupportedOperationError`. Configuring NGN cards to 9PSB
 * today therefore turns NGN card operations into guaranteed failures. That is a
 * provider-readiness problem, not a routing one — see
 * docs/9psb-card-issuance-open-questions.md. The same caution applies to any new
 * issuer: implement and verify its adapter before pointing a currency at it.
 */

import type { ProviderName } from "../payment/types/IPaymentProvider.js";
import {
  cardIssuingCapability,
  primaryProviderFor,
} from "../payment/config/ProviderCapabilities.js";

/**
 * The issuer for a card currency.
 *
 * Returns `ProviderName` rather than a two-vendor union: the point of the change
 * is that this can be any registered provider. Card issuing takes the PRIMARY of
 * the configured chain — there is deliberately no automatic fallback to a second
 * issuer, because a card is a durable object that lives at one issuer. Silently
 * creating a customer's card somewhere other than where the rest of their cards
 * live would split their card estate across vendors with no record of why.
 */
export function cardProviderNameFor(currency: "USD" | "NGN"): ProviderName {
  return primaryProviderFor(cardIssuingCapability(currency));
}

/** The capability name for a currency — for diagnostics and error messages. */
export { cardIssuingCapability };
