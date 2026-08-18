/**
 * A transport double for the provider boundary.
 *
 * TEST SCOPE ONLY, AND STRUCTURALLY SO. This file is never imported by anything
 * under `src` outside `__tests__`, and a source-level test asserts that. There is
 * no environment variable that activates it, and the provider registry has no code
 * path that reaches it — the only way it runs is a test importing it directly.
 *
 * WHY A TRANSPORT DOUBLE AND NOT A PROVIDER DOUBLE
 *
 *   Faking `CollectionProvider` would test nothing about the adapter: the mapping
 *   between Flutterwave's shapes and ours, the error classification, and the
 *   indeterminate handling are exactly where the risk is. Substituting `fetch`
 *   instead exercises all of that.
 *
 *   The payloads here are shaped from the response bodies in Flutterwave's own
 *   documentation. They are NOT evidence that the integration works — only a live
 *   round-trip is, and that is `blockedTest("FLW-CRED", …)`. What they establish is
 *   that our side handles the documented shapes and, more importantly, the
 *   undocumented failures.
 */
import type { FetchLike } from "../../providers/flutterwave/v3/client.js";

export interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

export interface TransportDouble {
  readonly fetch: FetchLike;
  readonly calls: RecordedCall[];
  /** Queue a JSON response for the next matching request. */
  reply(status: number, body: unknown): void;
  /** Queue a raw body, for the non-JSON case. */
  replyRaw(status: number, body: string): void;
  /** Make the next call fail in transport, as a timeout or dropped connection. */
  failWith(error: Error): void;
  lastCall(): RecordedCall | undefined;
}

export function createTransportDouble(): TransportDouble {
  const calls: RecordedCall[] = [];
  const queue: (
    | { kind: "response"; status: number; body: string }
    | { kind: "throw"; error: Error }
  )[] = [];

  const double: TransportDouble = {
    calls,

    fetch: async (url, init) => {
      calls.push({
        url,
        method: init.method,
        body: init.body === undefined ? undefined : JSON.parse(init.body),
        headers: init.headers,
      });

      const next = queue.shift();
      if (!next) {
        throw new Error(
          `The transport double received an unexpected ${init.method} ${url}. ` +
            `Queue a response with reply() first — an unqueued call is a test defect, ` +
            `not something to answer with a default.`,
        );
      }
      if (next.kind === "throw") throw next.error;
      return { status: next.status, text: async () => next.body };
    },

    reply(status, body) {
      queue.push({ kind: "response", status, body: JSON.stringify(body) });
    },

    replyRaw(status, body) {
      queue.push({ kind: "response", status, body });
    },

    failWith(error) {
      queue.push({ kind: "throw", error });
    },

    lastCall() {
      return calls.at(-1);
    },
  };

  return double;
}

/** A timeout, as `AbortSignal.timeout` raises it. */
export function timeoutError(): Error {
  const error = new Error("The operation was aborted due to timeout");
  error.name = "TimeoutError";
  return error;
}

// ---------------------------------------------------------------------------
// Payloads shaped from Flutterwave's documented responses
// ---------------------------------------------------------------------------

/** Dynamic virtual account. Note `amount` exceeds the transaction by the fee. */
export const DOC_DYNAMIC_VIRTUAL_ACCOUNT = {
  status: "success",
  message: "Virtual account created",
  data: {
    response_code: "02",
    response_message: "Transaction in progress",
    flw_ref: "UAYF2045178111012980726935",
    order_ref: "URF_1781110128750_5918935",
    account_number: "9519802749",
    frequency: "N/A",
    bank_name: "Flutterwave MFB",
    created_at: "2026-06-10 17:48:49",
    expiry_date: "2026-06-10 18:48:49",
    note: "Please make a bank transfer to Tester FLW",
    amount: "102.00",
  },
} as const;

/** Static account: no expiry, and `amount` is "0.00". */
export const DOC_STATIC_VIRTUAL_ACCOUNT = {
  status: "success",
  message: "Virtual account created",
  data: {
    response_code: "02",
    response_message: "Transaction in progress",
    flw_ref: "NDKZ8600178111021323728832",
    order_ref: "URF_1781110210729_7253035",
    account_number: "9587478607",
    bank_name: "Flutterwave MFB",
    created_at: "2026-06-10 17:50:13",
    expiry_date: "N/A",
    note: "Please make a bank transfer to Tester FLW",
    amount: "0.00",
  },
} as const;

/** A successful bank-transfer collection, as verification reports it. */
export const DOC_VERIFIED_COLLECTION = {
  status: "success",
  message: "Transaction fetched successfully",
  data: {
    id: 2028146660,
    tx_ref: "PPC-INV-001",
    flw_ref: "100004260420103413157701995493",
    amount: 100,
    charged_amount: 102,
    app_fee: 2,
    merchant_fee: 0,
    currency: "NGN",
    status: "successful",
    payment_type: "bank_transfer",
    processor_response: "success",
    created_at: "2026-04-20T10:34:22.000Z",
    customer: { email: "payer@example.test" },
  },
} as const;

/** The virtual-account webhook body, from the documentation. */
export const DOC_COLLECTION_WEBHOOK = {
  event: "charge.completed",
  data: {
    id: 2028146660,
    tx_ref: "PPC-INV-001",
    flw_ref: "100004260420103413157701995493",
    amount: 100,
    charged_amount: 102,
    app_fee: 2,
    currency: "NGN",
    status: "successful",
    payment_type: "bank_transfer",
    created_at: "2026-04-20T10:34:22.000Z",
    account_id: 96753,
    customer: { email: "payer@example.test" },
  },
  meta_data: {
    originatorname: "ADEDOTUN OBATOMI",
    bankname: "OPAY",
    bankcode: "100004",
    originatoraccountnumber: "813*******00",
  },
  "event.type": "BANK_TRANSFER_TRANSACTION",
} as const;

/** Payout subaccount creation. `bank_name` is where "Flutterwave MFB" comes from. */
export const DOC_PAYOUT_SUBACCOUNT = {
  status: "success",
  message: "Payout subaccount created",
  data: {
    id: 461321,
    account_reference: "PSA99ED511CDC4837622",
    account_name: "Acme Payments Ltd",
    barter_id: "234000003482960",
    email: "support@acme.test",
    country: "NG",
    nuban: "9309258634",
    bank_name: "Flutterwave MFB",
    bank_code: "090567",
    status: "ACTIVE",
    created_at: "2026-07-22T12:54:03.000Z",
  },
} as const;

/** Collection subaccount creation, for the split structure. */
export const DOC_COLLECTION_SUBACCOUNT = {
  status: "success",
  message: "Subaccount created",
  data: {
    id: 9530,
    account_number: "0690000037",
    account_bank: "044",
    full_name: "Acme Payments Ltd",
    created_at: "2026-04-21T10:43:24.000Z",
    split_type: "percentage",
    split_value: 0.2,
    subaccount_id: "RS_FB312AA6C2C84A13421F3079E714F2CB",
    bank_name: "ACCESS BANK NIGERIA",
  },
} as const;

/** A transfer as created. `status: "NEW"` means queued, never completed. */
export const DOC_TRANSFER_CREATED = {
  status: "success",
  message: "Transfer Queued Successfully",
  data: {
    id: 2024116,
    account_number: "0690000031",
    bank_code: "044",
    full_name: "Acme Payments Ltd",
    created_at: "2026-08-26T12:31:01.000Z",
    currency: "NGN",
    debit_currency: "NGN",
    amount: 10000,
    fee: 45,
    status: "NEW",
    reference: "PPC-PO-1",
    narration: "Merchant payout",
    complete_message: "",
    bank_name: "ACCESS BANK NIGERIA",
  },
} as const;

/** A v3 error envelope, which can arrive with HTTP 200. */
export const DOC_ERROR_ENVELOPE = {
  status: "error",
  message: "Invalid account number provided",
  data: null,
} as const;
