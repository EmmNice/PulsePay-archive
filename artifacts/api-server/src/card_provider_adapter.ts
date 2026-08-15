/**
 * PulsePay Card Provider Adapter
 *
 * Backward-compatible shim that delegates to the PaymentAbstraction Layer
 * (server/payment/AllaweeAdapter) while keeping the same exported function
 * signatures that routes.ts depends on.
 *
 * FX calculation logic remains here because it is business logic, not provider
 * logic — the adapter layer only receives a pre-calculated USD amount.
 */

import { PaymentProviderFactory } from "./payment/PaymentProviderFactory";
import { paymentConfig } from "./payment/config/PaymentConfig";
import type { MerchantTokenDTO } from "./payment/types/dtos";

/*
 * Whether card requests reach the issuer is decided by paymentConfig, not here.
 *
 * This module used to compute its own answer: MOCK_MODE (no key) and
 * EFFECTIVE_MOCK (no key OR not a live_ key), with a startup warning that a test
 * key means "cards will be mocked locally". That model was deliberately retired
 * in PaymentConfig — fabrication now requires an explicit ALLOW_MOCK_CARDS=true,
 * precisely so a sandbox key could not silently turn the card product into
 * invented PANs — but these constants were left behind, unused by any routing
 * decision and contradicting the adapter they front. Anything reading them, or
 * the warning they printed, was told cards were mocked while the adapter was
 * calling the provider for real.
 *
 * Exported here so callers that need the same answer as the adapter ask one
 * question instead of guessing from a key prefix.
 */
export const CARDS_ARE_FABRICATED = paymentConfig.allawee.mockCardsAllowed;

if (!paymentConfig.allawee.enabled) {
  console.warn("[CardAdapter] ALLAWEE_API_KEY not set — card issuance will fail rather than fabricate.");
} else if (CARDS_ARE_FABRICATED) {
  console.warn("[CardAdapter] ALLOW_MOCK_CARDS=true — cards are FABRICATED locally and cannot transact.");
}

// Re-export the MerchantToken type for consumers that import it from here
export type { MerchantTokenDTO as MerchantToken };

export interface CardProviderResult {
  cardId: string;
  maskedNumber: string;
  fullCardNumber?: string; // full PAN — only present for mock cards
  cvv?: string;            // 3-digit CVV — only present for mock cards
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

// ── Helpers ───────────────────────────────────────────────────────────────────

function getAllawee() {
  return PaymentProviderFactory.getProvider("allawee");
}

// ── Card Management ───────────────────────────────────────────────────────────

export async function createCard(params: {
  userId: string;
  currency: "USD" | "NGN";
  nameOnCard: string;
  fundingAmountUsd?: number;
}): Promise<CardProviderResult> {
  const card = await getAllawee().createVirtualCard(params);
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

export async function freezeCard(cardId: string): Promise<{ status: string }> {
  const result = await getAllawee().freezeVirtualCard(cardId);
  return { status: result.status };
}

export async function unfreezeCard(cardId: string): Promise<{ status: string }> {
  const result = await getAllawee().unfreezeVirtualCard(cardId);
  return { status: result.status };
}

/**
 * Fetch the card from the issuer.
 *
 * Used by /reveal to obtain the CVV at request time, because the CVV is not
 * stored anywhere (PCI DSS). Goes through the adapter so mock cards short-circuit
 * instead of hitting the provider. Returns null when the issuer has nothing to
 * say — callers must degrade rather than fabricate.
 */
export async function getCard(cardId: string): Promise<{ cvv?: string; status?: string } | null> {
  try {
    const card = await getAllawee().getVirtualCard(cardId);
    return (card as { cvv?: string; status?: string }) ?? null;
  } catch {
    return null;
  }
}

export async function terminateCard(cardId: string): Promise<void> {
  await getAllawee().terminateVirtualCard(cardId);
}

/**
 * Credit an already-converted USD amount to the card at the issuer.
 *
 * This used to be `fundCardUsd`, which did three things: computed the FX
 * conversion, called the issuer, and returned the margin. That coupling caused
 * the bug it is being split to fix — because the conversion and the provider call
 * were one await, there was no point between them at which the caller could take
 * the customer's naira, so the issuer was funded before the wallet was debited.
 *
 * The arithmetic now lives in `cards/fx.ts` (the single rate authority) and this
 * function does exactly one thing: tell the issuer. The caller decides the order,
 * which is the only place that decision can safely be made.
 */
export async function fundCardUsdAtIssuer(params: {
  cardId: string;
  amountUsd: number;
}): Promise<void> {
  // Delegate real API call to AllaweeAdapter (handles mock internally)
  await getAllawee().fundVirtualCard(params.cardId, params.amountUsd);
}

/**
 * Fund a NGN card directly (no FX conversion, 1:1 NGN).
 */
export async function fundCardNgn(params: {
  cardId: string;
  amountNgn: number;
}): Promise<{ amountNgn: number }> {
  // NGN cards are always stored locally — no provider API call needed
  return { amountNgn: params.amountNgn };
}

/**
 * Withdraw from card back to wallet.
 * USD card → converts at the wholesale rate (no markup on the way out).
 * NGN card → 1:1.
 *
 * The rate is passed in rather than read here, because `cards/fx.ts` is the only
 * module that reads it.
 */
export async function withdrawFromCard(params: {
  cardId: string;
  currency: string;
  amount: number;
  fxBaseRate: number;
}): Promise<{ amountNgn: number }> {
  const amountNgn =
    params.currency === "USD"
      ? parseFloat((params.amount * params.fxBaseRate).toFixed(2))
      : params.amount;

  if (params.currency === "USD") {
    await getAllawee().withdrawFromVirtualCard(params.cardId, params.amount);
  }

  return { amountNgn };
}

export async function getCardTransactions(cardId: string): Promise<any[]> {
  return getAllawee().getCardTransactions(cardId);
}

// ── Merchant Token Management ─────────────────────────────────────────────────

export async function getMerchantTokens(cardId: string): Promise<MerchantTokenDTO[]> {
  return getAllawee().listMerchantTokens(cardId);
}

export async function revokeMerchantToken(
  cardId: string,
  tokenId: string,
): Promise<{ success: boolean; merchantName: string }> {
  return getAllawee().revokeMerchantToken(cardId, tokenId);
}
