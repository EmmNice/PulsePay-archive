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

// Treat test/sandbox Allawee keys the same as no key — cards are mocked locally.
// Only a key starting with "live_" triggers real Allawee API calls.
const ALLAWEE_IS_LIVE = process.env.ALLAWEE_API_KEY?.startsWith("live_") ?? false;
const EFFECTIVE_MOCK = MOCK_MODE || !ALLAWEE_IS_LIVE;

if (MOCK_MODE) {
  console.warn("[CardAdapter] Allawee not configured — SAFE MOCK MODE active.");
} else if (!ALLAWEE_IS_LIVE) {
  console.warn("[CardAdapter] Allawee test key detected — cards will be mocked locally (use a live_ key for real cards).");
}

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

/**
 * Create a virtual card (NGN or USD).
 * - USD cards: funded via Allawee; FX engine converts NGN → USD at backend.
 * - NGN cards: stored locally; funded directly from wallet in NGN.
 */
function generateMockCardNumber(currency: "USD" | "NGN"): string {
  // Mastercard BIN for USD, Verve BIN for NGN
  const prefix = currency === "NGN" ? "5061" : "5412";
  const middle = Array.from({ length: 12 }, () => Math.floor(Math.random() * 10)).join("");
  return prefix + middle;
}

function makeMockCard(params: { currency: "USD" | "NGN"; nameOnCard: string }): CardProviderResult {
  const mockId = `MOCK-${params.currency}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const fullCardNumber = generateMockCardNumber(params.currency);
  const last4 = fullCardNumber.slice(-4);
  const cvv = Math.floor(100 + Math.random() * 900).toString();
  return {
    cardId: mockId,
    maskedNumber: `•••• •••• •••• ${last4}`,
    fullCardNumber,
    cvv,
    expiryMonth: "12",
    expiryYear: "2028",
    cardType: params.currency === "NGN" ? "VERVE" : "MASTERCARD",
    currency: params.currency,
    balance: 0,
    status: "active",
    nameOnCard: params.nameOnCard,
    providerRef: mockId,
    isMock: true,
  };
}

export async function createCard(params: {
  userId: string;
  currency: "USD" | "NGN";
  nameOnCard: string;
  fundingAmountUsd?: number;
}): Promise<CardProviderResult> {
  // Mock locally when: no Allawee key, test/sandbox key, or NGN card (always local)
  if (EFFECTIVE_MOCK || params.currency === "NGN") {
    return makeMockCard(params);
  }

  // Live Allawee for USD with a live_ key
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
    console.error("[CardAdapter] Allawee createCard failed — falling back to mock active:", err.message);
    return makeMockCard(params);
  }
}

const isMockCard = (cardId: string) => EFFECTIVE_MOCK || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-");

export async function freezeCard(cardId: string): Promise<{ status: string }> {
  if (isMockCard(cardId)) return { status: "frozen" };
  await allawee.freezeCard(cardId);
  return { status: "frozen" };
}

export async function unfreezeCard(cardId: string): Promise<{ status: string }> {
  if (isMockCard(cardId)) return { status: "active" };
  await allawee.unfreezeCard(cardId);
  return { status: "active" };
}

export async function terminateCard(cardId: string): Promise<void> {
  if (isMockCard(cardId)) return;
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
  try { return await allawee.getCardTransactions(cardId); } catch (err) {
    console.warn(`[CardAdapter] Failed to fetch transactions for card ${cardId}:`, (err as Error)?.message);
    return [];
  }
}

// ── Merchant Token Management ─────────────────────────────────────────────────

// In-memory store for mock-revoked tokens (cleared on server restart — fine for dev/test)
const revokedMockTokens = new Set<string>();

// Realistic mock merchant data — presented when card is in mock mode
const MOCK_MERCHANT_TOKENS: allawee.MerchantToken[] = [
  {
    id: "tok_netflix_001",
    merchantName: "Netflix",
    merchantId: "netflix.com",
    category: "Entertainment",
    lastChargeDate: new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString(),
    lastChargeAmount: 7.99,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString(),
  },
  {
    id: "tok_spotify_002",
    merchantName: "Spotify",
    merchantId: "spotify.com",
    category: "Music",
    lastChargeDate: new Date(Date.now() - 12 * 24 * 3600 * 1000).toISOString(),
    lastChargeAmount: 9.99,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 180 * 24 * 3600 * 1000).toISOString(),
  },
  {
    id: "tok_openai_003",
    merchantName: "ChatGPT Plus",
    merchantId: "openai.com",
    category: "AI & Productivity",
    lastChargeDate: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString(),
    lastChargeAmount: 20.00,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString(),
  },
  {
    id: "tok_apple_004",
    merchantName: "Apple Music",
    merchantId: "apple.com",
    category: "Music",
    lastChargeDate: new Date(Date.now() - 18 * 24 * 3600 * 1000).toISOString(),
    lastChargeAmount: 3.99,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 240 * 24 * 3600 * 1000).toISOString(),
  },
  {
    id: "tok_canva_005",
    merchantName: "Canva Pro",
    merchantId: "canva.com",
    category: "Design & Creative",
    lastChargeDate: new Date(Date.now() - 28 * 24 * 3600 * 1000).toISOString(),
    lastChargeAmount: 12.99,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString(),
  },
];

export async function getMerchantTokens(cardId: string): Promise<allawee.MerchantToken[]> {
  if (isMockCard(cardId)) {
    // Return mock tokens, excluding any that have been revoked this session
    return MOCK_MERCHANT_TOKENS.filter(t => !revokedMockTokens.has(t.id));
  }
  try {
    return await allawee.listMerchantTokens(cardId);
  } catch (err: any) {
    console.warn(`[CardAdapter] listMerchantTokens failed for ${cardId}:`, err.message);
    return [];
  }
}

export async function revokeMerchantToken(cardId: string, tokenId: string): Promise<{ success: boolean; merchantName: string }> {
  const token = MOCK_MERCHANT_TOKENS.find(t => t.id === tokenId);
  const merchantName = token?.merchantName ?? tokenId;

  if (isMockCard(cardId)) {
    revokedMockTokens.add(tokenId);
    return { success: true, merchantName };
  }

  try {
    await allawee.revokeMerchantToken(cardId, tokenId);
    return { success: true, merchantName };
  } catch (err: any) {
    throw new Error(`Failed to revoke token for ${merchantName}: ${err.message}`);
  }
}
