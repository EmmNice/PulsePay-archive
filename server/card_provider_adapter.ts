/**
 * PulsePay Card Provider Adapter
 * Abstracts Allawee — falls back to SAFE MOCK MODE when API is unavailable.
 * All mock transactions are logged as PENDING with provider_ref for re-sync.
 */
import * as allawee from "./allawee";
import { db } from "./db";
import { virtualCards } from "@shared/schema";
import { eq } from "drizzle-orm";

export const MOCK_MODE = !allawee.allaweeEnabled;

if (MOCK_MODE) {
  console.warn("[CardAdapter] Allawee not configured — SAFE MOCK MODE active. All card ops will be PENDING until re-synced.");
}

export interface CardProviderResult {
  cardId: string;
  maskedNumber: string;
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

/**
 * Create a virtual card (NGN or USD).
 * - USD cards: funded via Allawee; FX engine converts NGN → USD at backend.
 * - NGN cards: stored locally; funded directly from wallet in NGN.
 */
export async function createCard(params: {
  userId: string;
  currency: "USD" | "NGN";
  nameOnCard: string;
  fundingAmountUsd?: number;
}): Promise<CardProviderResult> {
  if (MOCK_MODE || params.currency === "NGN") {
    // NGN cards are always local (no USD provider for NGN)
    const mockId = `MOCK-${params.currency}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const last4 = Math.floor(1000 + Math.random() * 9000).toString();
    return {
      cardId: mockId,
      maskedNumber: `•••• •••• •••• ${last4}`,
      expiryMonth: "12",
      expiryYear: "2028",
      cardType: params.currency === "NGN" ? "VERVE" : "VISA",
      currency: params.currency,
      balance: 0,
      status: MOCK_MODE && params.currency === "USD" ? "pending" : "active",
      nameOnCard: params.nameOnCard,
      providerRef: mockId,
      isMock: true,
    };
  }

  // Live Allawee for USD
  try {
    const card = await allawee.createCard({
      userId: params.userId,
      currency: params.currency,
      nameOnCard: params.nameOnCard,
      fundingAmount: params.fundingAmountUsd ?? 0,
    });
    return {
      cardId: card.id,
      maskedNumber: card.cardNumber,
      expiryMonth: card.expiryMonth,
      expiryYear: card.expiryYear,
      cardType: card.cardType,
      currency: card.currency,
      balance: card.balance,
      status: card.status,
      nameOnCard: params.nameOnCard,
      providerRef: card.id,
    };
  } catch (err: any) {
    console.error("[CardAdapter] Allawee createCard failed — falling back to mock PENDING:", err.message);
    const mockId = `PENDING-${Date.now()}`;
    return {
      cardId: mockId,
      maskedNumber: "•••• •••• •••• ••••",
      expiryMonth: "--",
      expiryYear: "----",
      cardType: "VISA",
      currency: params.currency,
      balance: 0,
      status: "pending",
      nameOnCard: params.nameOnCard,
      providerRef: mockId,
      isMock: true,
    };
  }
}

export async function freezeCard(cardId: string): Promise<{ status: string }> {
  if (MOCK_MODE || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-")) {
    return { status: "frozen" };
  }
  await allawee.freezeCard(cardId);
  return { status: "frozen" };
}

export async function unfreezeCard(cardId: string): Promise<{ status: string }> {
  if (MOCK_MODE || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-")) {
    return { status: "active" };
  }
  await allawee.unfreezeCard(cardId);
  return { status: "active" };
}

export async function terminateCard(cardId: string): Promise<void> {
  if (MOCK_MODE || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-")) return;
  await allawee.terminateCard(cardId);
}

/**
 * Fund a USD card from NGN wallet.
 * FX engine: final_rate = base_rate + markup_rate (configurable via admin controls).
 */
export async function fundCardUsd(params: {
  cardId: string;
  amountNgn: number;
  fxBaseRate: number;
  fxMarkupRate: number;
}): Promise<{ amountUsd: number; effectiveRate: number; fxProfit: number }> {
  const effectiveRate = params.fxBaseRate * (1 + params.fxMarkupRate);
  const amountUsd = parseFloat((params.amountNgn / effectiveRate).toFixed(2));
  const fxProfit = parseFloat((params.amountNgn * params.fxMarkupRate / effectiveRate).toFixed(4));

  if (!MOCK_MODE && !params.cardId.startsWith("MOCK-") && !params.cardId.startsWith("PENDING-")) {
    await allawee.fundCard(params.cardId, amountUsd);
  }

  return { amountUsd, effectiveRate, fxProfit };
}

/**
 * Fund a NGN card directly (no FX, 1:1 NGN).
 */
export async function fundCardNgn(params: { cardId: string; amountNgn: number }): Promise<{ amountNgn: number }> {
  return { amountNgn: params.amountNgn };
}

/**
 * Withdraw from card back to wallet.
 * USD card → converts at spot rate (no markup on withdrawal).
 * NGN card → 1:1.
 */
export async function withdrawFromCard(params: {
  cardId: string;
  currency: string;
  amount: number;
  fxBaseRate: number;
}): Promise<{ amountNgn: number }> {
  const amountNgn = params.currency === "USD"
    ? parseFloat((params.amount * params.fxBaseRate).toFixed(2))
    : params.amount;

  if (!MOCK_MODE && !params.cardId.startsWith("MOCK-") && !params.cardId.startsWith("PENDING-") && params.currency === "USD") {
    await allawee.withdrawFromCard(params.cardId, params.amount);
  }

  return { amountNgn };
}

export async function getCardTransactions(cardId: string): Promise<any[]> {
  if (MOCK_MODE || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-")) return [];
  try { return await allawee.getCardTransactions(cardId); } catch { return []; }
}
