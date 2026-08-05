/**
 * Allawee Virtual Card API client.
 * Gracefully degrades when ALLAWEE_API_KEY is not set.
 */

const ALLAWEE_API_KEY = process.env.ALLAWEE_API_KEY;
const ALLAWEE_BASE_URL = process.env.ALLAWEE_BASE_URL || "https://api.allawee.com";

export const allaweeEnabled = !!ALLAWEE_API_KEY;

if (!allaweeEnabled) {
  console.warn("[Allawee] ALLAWEE_API_KEY not set — virtual card features disabled in dev mode.");
}

async function allaweeRequest<T = any>(method: string, path: string, body?: object): Promise<T> {
  if (!ALLAWEE_API_KEY) throw new Error("Allawee API key not configured");

  const res = await fetch(`${ALLAWEE_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${ALLAWEE_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000), // 30 s — prevents indefinite hang
  });

  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`Allawee non-JSON: ${text.slice(0, 200)}`); }

  if (!res.ok || data.status === "error") {
    throw new Error(data.message || `Allawee ${method} ${path} failed: ${res.status}`);
  }

  return data.data ?? data;
}

export interface AllaweeCard {
  id: string;
  cardNumber: string;      // masked: •••• •••• •••• 1234
  expiryMonth: string;
  expiryYear: string;
  cvv?: string;
  currency: string;        // USD | EUR | GBP
  balance: number;
  status: "active" | "frozen" | "terminated";
  cardType: string;        // VISA | MASTERCARD
  createdAt: string;
}

export async function createCard(params: {
  userId: string;
  currency?: string;
  nameOnCard: string;
  fundingAmount?: number;
}): Promise<AllaweeCard> {
  return allaweeRequest("POST", "/v1/cards", {
    currency: params.currency ?? "USD",
    nameOnCard: params.nameOnCard,
    fundingAmount: params.fundingAmount ?? 0,
    userId: params.userId,
  });
}

export async function getCard(cardId: string): Promise<AllaweeCard> {
  return allaweeRequest("GET", `/v1/cards/${cardId}`);
}

export async function listCards(userId: string): Promise<AllaweeCard[]> {
  const data = await allaweeRequest("GET", `/v1/cards?userId=${userId}`);
  return Array.isArray(data) ? data : [];
}

export async function freezeCard(cardId: string): Promise<AllaweeCard> {
  return allaweeRequest("POST", `/v1/cards/${cardId}/freeze`);
}

export async function unfreezeCard(cardId: string): Promise<AllaweeCard> {
  return allaweeRequest("POST", `/v1/cards/${cardId}/unfreeze`);
}

export async function terminateCard(cardId: string): Promise<void> {
  await allaweeRequest("DELETE", `/v1/cards/${cardId}`);
}

export async function fundCard(cardId: string, amountUsd: number): Promise<AllaweeCard> {
  return allaweeRequest("POST", `/v1/cards/${cardId}/fund`, { amount: amountUsd });
}

export async function withdrawFromCard(cardId: string, amountUsd: number): Promise<AllaweeCard> {
  return allaweeRequest("POST", `/v1/cards/${cardId}/withdraw`, { amount: amountUsd });
}

export async function getCardTransactions(cardId: string): Promise<any[]> {
  const data = await allaweeRequest("GET", `/v1/cards/${cardId}/transactions`);
  return Array.isArray(data) ? data : [];
}

// Lightweight, read-only connectivity check for /api/diag/allawee — does not
// create/modify anything. Confirms the API key + base URL actually reach a
// live, authenticated Allawee endpoint (same pattern used to catch the 9PSB
// missing-prefix and case-sensitivity bugs).
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  if (!allaweeEnabled) return { ok: false, message: "ALLAWEE_API_KEY not set" };
  try {
    await allaweeRequest("GET", "/v1/cards?userId=__diag_test__");
    return { ok: true, message: "Allawee API reachable and authenticated" };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}

// ── Customer Profile (KYC Tier 2) ────────────────────────────────────────────

export interface AllaweeCustomer {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  status: string; // PENDING | PENDING_ADDRESS | APPROVED | FAILED
}

export async function createCustomer(params: {
  firstName: string;
  lastName: string;
  email: string;
  bvn: string;
  dateOfBirth: string; // YYYY-MM-DD
  phone: string;
}): Promise<AllaweeCustomer> {
  return allaweeRequest("POST", "/v1/customers", params);
}

export async function verifyCustomerAddress(params: {
  customerId: string;
  address: string;
  city: string;
  state: string;
  country?: string;
  documentType?: string; // UTILITY_BILL | BANK_STATEMENT | GOVERNMENT_ID
  documentUrl?: string;
}): Promise<AllaweeCustomer> {
  const { customerId, ...body } = params;
  return allaweeRequest("PUT", `/v1/customers/${customerId}/address`, {
    ...body,
    country: body.country ?? "NG",
  });
}

export async function getCustomer(customerId: string): Promise<AllaweeCustomer> {
  return allaweeRequest("GET", `/v1/customers/${customerId}`);
}

export async function terminateCustomerCards(customerId: string): Promise<void> {
  await allaweeRequest("DELETE", `/v1/customers/${customerId}/cards`);
}

// ── Merchant Token Management ─────────────────────────────────────────────────
// Merchant tokens are recurring billing authorizations stored by the card network.
// PCI DSS: token IDs are non-sensitive references — safe to store and log.

export interface MerchantToken {
  id: string;             // Aggregator token reference
  merchantName: string;   // Human-readable merchant name
  merchantId: string;     // Aggregator merchant identifier
  category: string;       // Entertainment | Music | Streaming | SaaS | Other
  lastChargeDate: string; // ISO date of last successful charge
  lastChargeAmount: number;
  currency: string;       // USD | EUR | GBP
  status: "active" | "paused" | "revoked";
  createdAt: string;
}

export async function listMerchantTokens(cardId: string): Promise<MerchantToken[]> {
  const data = await allaweeRequest("GET", `/v1/cards/${cardId}/linked-accounts`);
  return Array.isArray(data) ? data : [];
}

export async function revokeMerchantToken(cardId: string, tokenId: string): Promise<{ status: string }> {
  return allaweeRequest("DELETE", `/v1/cards/${cardId}/linked-accounts/${tokenId}`);
}
