import { PaymentProviderFactory } from "./payment/PaymentProviderFactory";
import { paymentConfig } from "./payment/config/PaymentConfig";
import type { ProviderName } from "./payment/types/IPaymentProvider";
import { cardProviderNameFor } from "./cards/provider-routing";
import type {
  CardBillingAddress,
  CardFundingReceipt,
  MerchantTokenDTO,
} from "./payment/types/dtos";

export const CARDS_ARE_FABRICATED = paymentConfig.cards.mockCardsAllowed;

export type { MerchantTokenDTO as MerchantToken };

export interface CardProviderResult {
  cardId: string;
  maskedNumber: string;
  fullCardNumber?: string;
  cvv?: string;
  expiryMonth: string;
  expiryYear: string;
  cardType: string;
  currency: string;
  balance: number;
  status: "active" | "frozen" | "terminated" | "pending";
  nameOnCard: string;
  providerRef?: string;
  isMock?: boolean;
}

function getCardProvider(currency: "USD" | "NGN", issuedBy?: string | null) {
  if (issuedBy) {
    const name = issuedBy.trim().toLowerCase();
    if (PaymentProviderFactory.listProviders().includes(name as ProviderName)) {
      return PaymentProviderFactory.getProvider(name as ProviderName);
    }
    throw new Error(
      `This card is held at "${issuedBy}", which is no longer a provider PulsePay can reach, ` +
        `so it cannot be managed automatically. It has NOT been re-addressed to another ` +
        `issuer. Escalate to support with the card reference.`,
    );
  }
  return PaymentProviderFactory.getProvider(cardProviderNameFor(currency));
}

export async function createCard(params: {
  userId: string;
  currency: "USD" | "NGN";
  nameOnCard: string;
  fundingAmountUsd?: number;
  network?: string;
  issuedBy?: string;
  cardholder?: {
    phone: string;
    documentType?: string;
    documentNumber?: string;
  };
}): Promise<CardProviderResult> {
  const card = await getCardProvider(params.currency, params.issuedBy).createVirtualCard(params);
  return {
    cardId: card.cardId,
    maskedNumber: card.maskedNumber,
    fullCardNumber: card.fullCardNumber,
    cvv: card.cvv,
    expiryMonth: card.expiryMonth,
    expiryYear: card.expiryYear,
    cardType: card.cardType,
    currency: card.currency,
    balance: card.balance,
    status: card.status === "pending" ? "pending" : card.status,
    nameOnCard: card.nameOnCard,
    providerRef: card.providerRef,
    isMock: card.isMock,
  };
}

export async function freezeCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<{ status: string; confirmed?: boolean }> {
  const result = await getCardProvider(currency, issuedBy).freezeVirtualCard(cardId);
  return { status: result.status, confirmed: result.confirmed };
}

export async function unfreezeCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<{ status: string; confirmed?: boolean }> {
  const result = await getCardProvider(currency, issuedBy).unfreezeVirtualCard(cardId);
  return { status: result.status, confirmed: result.confirmed };
}

export async function getCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<IssuerCardRead | null> {
  try {
    const card = await getCardProvider(currency, issuedBy).getVirtualCard(cardId);
    if (!card) return null;
    return {
      cardId: card.cardId,
      status: card.status,
      currency: card.currency,
      nameOnCard: card.nameOnCard,
      cvv: card.cvv,
      fullCardNumber: card.fullCardNumber,
      maskedNumber: card.maskedNumber,
      expiryMonth: card.expiryMonth,
      expiryYear: card.expiryYear,
      balance: card.balance,
      cardType: card.cardType,
      billingAddress: card.billingAddress,
    };
  } catch {
    return null;
  }
}

export interface IssuerCardRead {
  cardId?: string;
  status?: string;
  currency?: string;
  nameOnCard?: string;
  cvv?: string;
  fullCardNumber?: string;
  maskedNumber?: string;
  expiryMonth?: string;
  expiryYear?: string;
  balance?: number;
  cardType?: string;
  billingAddress?: CardBillingAddress;
}

export async function terminateCard(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<void> {
  await getCardProvider(currency, issuedBy).terminateVirtualCard(cardId);
}

export async function fundCardUsdAtIssuer(params: {
  cardId: string;
  amountUsd: number;
  issuedBy?: string | null;
}): Promise<CardFundingReceipt> {
  return await getCardProvider("USD", params.issuedBy).fundVirtualCard(
    params.cardId,
    params.amountUsd,
    "USD",
  );
}

export async function fundCardAtIssuer(params: {
  cardId: string;
  amount: number;
  currency: "USD" | "NGN";
  issuedBy?: string | null;
}): Promise<CardFundingReceipt> {
  return await getCardProvider(params.currency, params.issuedBy).fundVirtualCard(
    params.cardId,
    params.amount,
    params.currency,
  );
}

export async function withdrawFromCard(params: {
  cardId: string;
  currency: string;
  amount: number;
  issuedBy?: string | null;
}): Promise<CardWithdrawalOutcome> {
  const currency = params.currency === "NGN" ? "NGN" : "USD";
  const provider = getCardProvider(currency, params.issuedBy);
  const receipt = await provider.withdrawFromVirtualCard(params.cardId, params.amount, currency);

  return {
    settlement:
      provider.withdrawalSettlement === "CONFIRMED_BY_WEBHOOK" ? "PENDING_CONFIRMATION" : "CONFIRMED",
    providerTransactionId: receipt.providerTransactionId,
    providerRef: receipt.providerReference,
  };
}

export async function setCardPin(params: {
  cardId: string;
  currency: string;
  pin: string;
  issuedBy?: string | null;
}): Promise<"SET" | "NOT_SUPPORTED"> {
  if (!cardPinSupported({ currency: params.currency, issuedBy: params.issuedBy })) {
    return "NOT_SUPPORTED";
  }
  const provider = getCardProvider(params.currency === "USD" ? "USD" : "NGN", params.issuedBy);
  await provider.setCardPin!(params.cardId, params.pin);
  return "SET";
}

export function cardPinSupported(params: {
  currency: string | null | undefined;
  issuedBy?: string | null;
}): boolean {
  const currency = (params.currency ?? "NGN").toUpperCase();
  try {
    const provider = getCardProvider(currency === "USD" ? "USD" : "NGN", params.issuedBy);
    const supported = provider.cardPinCurrencies;
    return !!provider.setCardPin && !!supported && supported.includes(currency);
  } catch {
    return false;
  }
}

export function merchantTokensSupported(params: {
  currency: string | null | undefined;
  issuedBy?: string | null;
}): boolean {
  const currency = (params.currency ?? "NGN").toUpperCase();
  try {
    return !!getCardProvider(currency === "USD" ? "USD" : "NGN", params.issuedBy)
      .supportsMerchantTokens;
  } catch {
    return false;
  }
}

export interface CardWithdrawalOutcome {
  settlement: "CONFIRMED" | "PENDING_CONFIRMATION";
  providerTransactionId: string | null;
  providerRef: string | null;
}

export async function getCardTransactions(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<any[]> {
  return getCardProvider(currency, issuedBy).getCardTransactions(cardId);
}

export async function getMerchantTokens(
  cardId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<MerchantTokenDTO[]> {
  return getCardProvider(currency, issuedBy).listMerchantTokens(cardId);
}

export async function revokeMerchantToken(
  cardId: string,
  tokenId: string,
  currency: "USD" | "NGN",
  issuedBy?: string | null,
): Promise<{ success: boolean; merchantName: string }> {
  return getCardProvider(currency, issuedBy).revokeMerchantToken(cardId, tokenId);
}
