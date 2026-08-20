/**
 * The card issuer, as the core card system sees it.
 *
 * ## Why this module exists
 *
 * `card_provider_adapter.ts` already routed card *object* operations (create,
 * freeze, fund, terminate, tokens) through `PaymentProviderFactory`. But the
 * card-issuer CUSTOMER lifecycle did not: `routes.ts` imported the Allawee module
 * directly and called `allawee.createCustomer(...)`,
 * `allawee.verifyCustomerAddress(...)` and `allawee.getCustomer(...)`, gated on
 * `allawee.allaweeEnabled`. So the routes layer knew the issuer's name, and
 * changing issuer meant editing KYC and card-creation routes.
 *
 * Those operations are already on `IPaymentProvider` (`createCustomer`,
 * `verifyCustomerAddress`, `getCustomer`, `terminateCustomerCards`). This module
 * is the seam that lets core code reach them by capability instead of by vendor.
 *
 * ## Which issuer answers
 *
 * Customer registration belongs to a CURRENCY's issuer, because that is the
 * granularity the product needs (NGN and USD cards may sit at different vendors).
 * Callers that are registering a customer ahead of any specific card — the KYC
 * pre-registration path — use `defaultCardIssuerCurrency()`, which is documented
 * below and is deliberately explicit rather than hidden.
 */

import type { IPaymentProvider, ProviderName } from "../payment/types/IPaymentProvider.js";
import type { CustomerDTO } from "../payment/types/dtos.js";
import { PaymentProviderFactory } from "../payment/PaymentProviderFactory.js";
import { providerConfigured } from "../payment/config/ProviderCapabilities.js";
import { cardProviderNameFor } from "./provider-routing.js";

export type CardCurrency = "USD" | "NGN";

/**
 * The currency whose issuer owns customer registration when no card exists yet.
 *
 * USD, because that is where PulsePay's card product actually issues today and
 * where the customer record has always been created. This is a named constant
 * rather than an inline literal so that a deployment which moves the customer
 * record elsewhere has one place to look — and so the choice is visible in review
 * instead of buried in a KYC route.
 */
export function defaultCardIssuerCurrency(): CardCurrency {
  return "USD";
}

/** The resolved issuer adapter for a card currency. */
export function cardIssuerFor(currency: CardCurrency): IPaymentProvider {
  return PaymentProviderFactory.getProvider(cardProviderNameFor(currency));
}

/** Who issues this currency — for logs, diagnostics and failure records. */
export function cardIssuerName(currency: CardCurrency): ProviderName {
  return cardProviderNameFor(currency);
}

/**
 * Is the issuer for this currency usable?
 *
 * Replaces the `allawee.allaweeEnabled` checks that used to gate card and KYC
 * routes. Core code asks about the ROLE, not the vendor, so pointing a currency at
 * a different issuer needs no edit here or at any call site.
 */
export function cardIssuingConfigured(currency: CardCurrency = defaultCardIssuerCurrency()): boolean {
  return providerConfigured(cardProviderNameFor(currency));
}

/**
 * Register the customer with the card issuer.
 *
 * Returns the issuer's customer record. Throws whatever the adapter throws —
 * callers already handle failure (KYC pre-registration warns and retries at Tier
 * 2; card creation refuses to proceed), and swallowing it here would hide a
 * registration that must succeed before a card can exist.
 */
export function registerCardCustomer(
  params: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
  },
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<CustomerDTO> {
  return cardIssuerFor(currency).createCustomer(params);
}

/** Submit the customer's address/document to the issuer for verification. */
export function verifyCardCustomerAddress(
  params: {
    customerId: string;
    address: string;
    city: string;
    state: string;
    country?: string;
    documentType?: string;
    documentUrl?: string;
  },
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<CustomerDTO> {
  return cardIssuerFor(currency).verifyCustomerAddress(params);
}

/** Read the customer back from the issuer. */
export function getCardCustomer(
  customerId: string,
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<CustomerDTO> {
  return cardIssuerFor(currency).getCustomer(customerId);
}

/** Terminate every card the issuer holds for this customer. */
export function terminateCardCustomerCards(
  customerId: string,
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<void> {
  return cardIssuerFor(currency).terminateCustomerCards(customerId);
}
