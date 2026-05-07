import crypto from "crypto";

const PAYSTACK_BASE = "https://api.paystack.co";

function getSecretKey(): string {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) throw new Error("PAYSTACK_SECRET_KEY is not configured");
  return key;
}

/** Detect test vs live from key prefix so we pick the right DVA bank. */
export function isTestMode(): boolean {
  const key = process.env.PAYSTACK_SECRET_KEY ?? "";
  return key.startsWith("sk_test_");
}

async function paystackPost(path: string, body: object): Promise<any> {
  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${getSecretKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as any;
  console.log(`[Paystack POST ${path}] →`, JSON.stringify(json, null, 2));
  if (!json.status) {
    throw new Error(json.message || `Paystack POST ${path} failed`);
  }
  return json.data;
}

async function paystackGet(path: string): Promise<any> {
  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${getSecretKey()}`,
      "Content-Type": "application/json",
    },
  });
  const json = (await res.json()) as any;
  console.log(`[Paystack GET ${path}] →`, JSON.stringify(json, null, 2));
  if (!json.status) {
    throw new Error(json.message || `Paystack GET ${path} failed`);
  }
  return json.data;
}

async function paystackPut(path: string, body: object): Promise<any> {
  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${getSecretKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as any;
  console.log(`[Paystack PUT ${path}] →`, JSON.stringify(json, null, 2));
  if (!json.status) {
    throw new Error(json.message || `Paystack PUT ${path} failed`);
  }
  return json.data;
}

export interface PaystackCustomer {
  customerCode: string;
  customerId: string;
}

export interface PaystackDVA {
  accountNumber: string;
  accountName: string;
  bankName: string;
  bankCode: string;
}

/**
 * Creates a Paystack customer with first_name, last_name, email, AND phone.
 * If the customer already exists (duplicate email), we fetch them and then
 * update them via PUT so phone + name are always in sync.
 */
export async function createOrGetCustomer(
  email: string,
  firstName: string,
  lastName: string,
  phone?: string | null,
): Promise<PaystackCustomer> {
  const createBody: Record<string, string> = {
    email,
    first_name: firstName || "PulsePay",
    last_name: lastName || "User",
  };
  if (phone) createBody.phone = phone;

  console.log(`[Paystack] Creating customer — email: ${email}, phone: ${phone ?? "NOT PROVIDED"}`);

  try {
    const data = await paystackPost("/customer", createBody);
    console.log(`[Paystack] ✅ Customer created — code: ${data.customer_code}`);
    return {
      customerCode: data.customer_code,
      customerId: String(data.id),
    };
  } catch (err: any) {
    // Customer with this email already exists — fetch them, then update with phone + name
    console.log(`[Paystack] Customer creation failed (${err.message}) — fetching existing by email…`);
    try {
      const existing = await paystackGet(`/customer/${encodeURIComponent(email)}`);
      const customerCode: string = existing.customer_code;
      const customerId: string = String(existing.id);

      // Always update with the latest name + phone so DVA creation succeeds
      const updateBody: Record<string, string> = {
        first_name: firstName || "PulsePay",
        last_name: lastName || "User",
      };
      if (phone) updateBody.phone = phone;

      console.log(`[Paystack] Updating customer ${customerCode} with phone: ${phone ?? "NOT PROVIDED"}`);
      await paystackPut(`/customer/${customerCode}`, updateBody);
      console.log(`[Paystack] ✅ Customer updated — code: ${customerCode}`);

      return { customerCode, customerId };
    } catch (fetchErr: any) {
      throw new Error(`Failed to fetch/update Paystack customer: ${fetchErr.message}`);
    }
  }
}

/**
 * Creates a Dedicated Virtual Account for an existing Paystack customer.
 * In test mode pass preferred_bank = "test-bank".
 * In live mode use "wema-bank" or "access-bank".
 */
export async function createDedicatedAccount(
  customerCode: string,
  preferredBank?: string,
): Promise<PaystackDVA> {
  const bank = preferredBank ?? (isTestMode() ? "test-bank" : "wema-bank");
  console.log(`[Paystack] Creating DVA — customer: ${customerCode}, bank: ${bank}`);
  const data = await paystackPost("/dedicated_account", {
    customer: customerCode,
    preferred_bank: bank,
  });
  console.log(`[Paystack] ✅ DVA created — account_number: ${data.account_number}, bank: ${data.bank?.name}`);
  return {
    accountNumber: data.account_number,
    accountName: data.account_name,
    bankName: data.bank?.name ?? bank,
    bankCode: data.bank?.id?.toString() ?? "",
  };
}

/**
 * Fallback: list dedicated accounts for a customer and return the first one.
 */
export async function fetchExistingDVA(customerCode: string): Promise<PaystackDVA | null> {
  try {
    console.log(`[Paystack] Fetching existing DVA for customer: ${customerCode}`);
    const data = await paystackGet(`/dedicated_account?customer=${encodeURIComponent(customerCode)}`);
    const accounts = Array.isArray(data) ? data : [];
    if (accounts.length === 0) {
      console.log(`[Paystack] No existing DVA found for customer: ${customerCode}`);
      return null;
    }
    const acct = accounts[0];
    console.log(`[Paystack] ✅ Found existing DVA — account_number: ${acct.account_number}`);
    return {
      accountNumber: acct.account_number,
      accountName: acct.account_name,
      bankName: acct.bank?.name ?? "",
      bankCode: acct.bank?.id?.toString() ?? "",
    };
  } catch (err) {
    console.error(`[Paystack] fetchExistingDVA error:`, err);
    return null;
  }
}

export function verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
  try {
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key) return false;
    const bodyStr = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
    const hash = crypto.createHmac("sha512", key).update(bodyStr).digest("hex");
    return hash === signature;
  } catch {
    return false;
  }
}
