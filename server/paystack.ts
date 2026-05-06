import crypto from "crypto";

const PAYSTACK_BASE = "https://api.paystack.co";

function getSecretKey(): string {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) throw new Error("PAYSTACK_SECRET_KEY is not configured");
  return key;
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
  if (!json.status) {
    throw new Error(json.message || `Paystack GET ${path} failed`);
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

export async function createOrGetCustomer(
  email: string,
  firstName: string,
  lastName: string,
): Promise<PaystackCustomer> {
  try {
    const data = await paystackPost("/customer", {
      email,
      first_name: firstName || "PulsePay",
      last_name: lastName || "User",
    });
    return {
      customerCode: data.customer_code,
      customerId: String(data.id),
    };
  } catch (err: any) {
    // If customer with email already exists, fetch them
    if (err.message?.toLowerCase().includes("email")) {
      try {
        const existing = await paystackGet(`/customer/${encodeURIComponent(email)}`);
        return {
          customerCode: existing.customer_code,
          customerId: String(existing.id),
        };
      } catch (fetchErr: any) {
        throw new Error(`Failed to fetch existing Paystack customer: ${fetchErr.message}`);
      }
    }
    throw new Error(`Failed to create Paystack customer: ${err.message}`);
  }
}

export async function createDedicatedAccount(
  customerCode: string,
  preferredBank = "wema-bank",
): Promise<PaystackDVA> {
  const data = await paystackPost("/dedicated_account", {
    customer: customerCode,
    preferred_bank: preferredBank,
  });
  return {
    accountNumber: data.account_number,
    accountName: data.account_name,
    bankName: data.bank?.name ?? preferredBank,
    bankCode: data.bank?.id?.toString() ?? "",
  };
}

export async function fetchExistingDVA(customerCode: string): Promise<PaystackDVA | null> {
  try {
    const data = await paystackGet(`/dedicated_account?customer=${encodeURIComponent(customerCode)}`);
    const accounts = Array.isArray(data) ? data : [];
    if (accounts.length === 0) return null;
    const acct = accounts[0];
    return {
      accountNumber: acct.account_number,
      accountName: acct.account_name,
      bankName: acct.bank?.name ?? "",
      bankCode: acct.bank?.id?.toString() ?? "",
    };
  } catch {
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
