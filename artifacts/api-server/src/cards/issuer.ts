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

export function defaultCardIssuerCurrency(): CardCurrency {
  return "USD";
}

export function cardIssuerFor(currency: CardCurrency): IPaymentProvider {
  return PaymentProviderFactory.getProvider(cardProviderNameFor(currency));
}

export function cardIssuerName(currency: CardCurrency): ProviderName {
  return cardProviderNameFor(currency);
}

export function cardIssuingConfigured(currency: CardCurrency = defaultCardIssuerCurrency()): boolean {
  return providerConfigured(cardProviderNameFor(currency));
}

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

export function getCardCustomer(
  customerId: string,
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<CustomerDTO> {
  return cardIssuerFor(currency).getCustomer(customerId);
}

export function terminateCardCustomerCards(
  customerId: string,
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<void> {
  return cardIssuerFor(currency).terminateCustomerCards(customerId);
}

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

export function cardCustomerIdFor(
  userId: string,
  currency: CardCurrency = defaultCardIssuerCurrency(),
): Promise<string | null> {
  return getProviderCustomerId(userId, cardProviderNameFor(currency));
}
