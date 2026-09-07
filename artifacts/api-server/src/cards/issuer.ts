/**
 * The card issuer, as the core card system sees it.
 *
 * ## Why this module exists
 *
 * `card_provider_adapter.ts` already routed card *object* operations (create,
 * freeze, fund, terminate, tokens) through `PaymentProviderFactory`. But the
 * card-issuer CUSTOMER lifecycle did not: `routes.ts` imported one vendor's module
 * directly and called its `createCustomer(...)`, `verifyCustomerAddress(...)` and
 * `getCustomer(...)` functions, gated on that vendor's own `enabled` flag. So the
 * routes layer knew the issuer's name, and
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
import {
  getProviderCustomerId,
  saveProviderCustomer,
} from "../payment/providerCustomers.js";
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
 * Replaces the vendor-specific `enabled` checks that used to gate card and KYC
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

/**
 * Get this user's customer id at the issuer for a currency, registering them if
 * they do not have one yet.
 *
 * ## Why this replaces the inline pre-registration
 *
 * `POST /api/cards/create` used to do this by hand, against one vendor:
 *
 *   if (cardIssuingConfigured() && !CARDS_ARE_FABRICATED && !user.vendorCustomerId) {
 *     const customer = await registerCardCustomer(...);
 *     await db.update(users).set({ vendorCustomerId: customer.customerId, ... });
 *   }
 *
 * Two problems once a second issuer exists. The obvious one is the column name:
 * one issuer's customer id written into another issuer's column is found by that other
 * issuer's webhook owner lookup and treated as its own customer. The subtler one is the
 * *condition* — `!user.vendorCustomerId` is false for any user who already has an id at
 * the first issuer, so a user who has used a card before would never be registered at
 * the new issuer, and their first Swerv card would fail with "no Swerv customer
 * id" and no obvious cause.
 *
 * Keying the question on (user, provider) fixes both. Identity is resolved for the
 * issuer that is actually about to be called.
 *
 * ## Idempotency
 *
 * `saveProviderCustomer` upserts on the `(user_id, provider)` unique index, so two
 * concurrent card creations cannot produce two rows. They could still produce two
 * *provider* customers if both miss the read — the second write simply wins. That
 * is the same exposure the previous code had, and it is bounded: an orphaned
 * customer record at the issuer costs nothing, whereas holding a lock across a
 * provider round-trip inside a card-creation request would be worse.
 */
export async function ensureCardCustomer(args: {
  userId: string;
  profile: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
  };
  currency?: CardCurrency;
}): Promise<{ customerId: string; provider: ProviderName; created: boolean }> {
  const currency = args.currency ?? defaultCardIssuerCurrency();
  const provider = cardProviderNameFor(currency);

  const existing = await getProviderCustomerId(args.userId, provider);
  if (existing) return { customerId: existing, provider, created: false };

  const customer = await registerCardCustomer(args.profile, currency);

  await saveProviderCustomer({
    userId: args.userId,
    provider,
    customerId: customer.customerId,
    status: customer.status,
  });

  return { customerId: customer.customerId, provider, created: true };
}

/**
 * This user's existing customer id at a currency's issuer, or null.
 *
 * Exposed so callers can ask "is this user registered with the issuer?" without
 * naming a vendor or a column.
 */
export function cardCustomerIdFor(
  userId: string,
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<string | null> {
  return getProviderCustomerId(userId, cardProviderNameFor(currency));
}
