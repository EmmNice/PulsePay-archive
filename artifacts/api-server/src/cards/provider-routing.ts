import type { ProviderName } from "../payment/types/IPaymentProvider.js";
import {
  cardIssuingCapability,
  primaryProviderFor,
} from "../payment/config/ProviderCapabilities.js";

export function cardProviderNameFor(currency: "USD" | "NGN"): ProviderName {
  return primaryProviderFor(cardIssuingCapability(currency));
}

export { cardIssuingCapability };
