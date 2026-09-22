/**
 * The one decision in the gift-card product that can lose money: when to refund.
 *
 * ## Why this suite is shaped around refusals rather than successes
 *
 * A voucher code is a bearer instrument. The moment the provider mints one it is spendable, whether or
 * not we managed to read the response. So the two errors are not symmetric:
 *
 *   · Refund a voucher that EXISTS → the customer keeps a spendable code and gets the money back.
 *     Unrecoverable, and invisible until the float is reconciled.
 *   · Fail to refund a voucher that does NOT exist → the customer is short until a human looks.
 *     Recoverable, and it sits in a queue with an alert on it.
 *
 * Every test below is therefore about the first kind. `creditWallet` is a TRIPWIRE, not a fake: on the
 * verdicts that must not refund it throws, so reaching a refund fails the test loudly instead of
 * quietly asserting a call count that someone could later relax.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);

/** `db.update(x).set(y).where(z)` — enough for the transaction status writes in settle.ts. */
const txWrites: Array<Record<string, unknown>> = [];
vi.mock("../db", () => ({
  db: {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          txWrites.push(values);
          return undefined;
        },
      }),
    }),
  },
  pool: { query: async () => ({ rows: [{ t: "voucher_orders" }] }) },
}));

/**
 * The tripwire. Tests that legitimately refund replace it per-case.
 *
 * Typed `any` deliberately: the default implementation only ever throws, which TypeScript infers as
 * `Promise<never>` and then refuses to let a test reassign to a function that returns a value.
 */
let creditWallet: any = vi.fn(async () => {
  throw new Error("REFUNDED ON A VERDICT THAT MUST NOT REFUND");
});
vi.mock("../storage", () => ({
  storage: {
    creditWallet: (...args: any[]) => (creditWallet as any)(...args),
  },
}));

let claimBillRefund = vi.fn(async () => true);
vi.mock("../bills/outcomeRecord", () => ({
  claimBillRefund: (...args: any[]) => (claimBillRefund as any)(...args),
}));

vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

const events: Array<{ type: string; severity?: string; details?: string }> = [];
vi.mock("../securityTelemetry", () => ({
  logSecurityEvent: async (type: string, opts: any = {}) => {
    events.push({ type, severity: opts.severity, details: opts.details });
  },
}));

const store = {
  markVoucherIssued: vi.fn(async () => true),
  markVoucherFailed: vi.fn(async () => true),
  markVoucherRefunded: vi.fn(async () => undefined),
  bumpVoucherRequery: vi.fn(async () => undefined),
};
vi.mock("../vouchers/store", () => ({
  markVoucherIssued: (...a: any[]) => (store.markVoucherIssued as any)(...a),
  markVoucherFailed: (...a: any[]) => (store.markVoucherFailed as any)(...a),
  markVoucherRefunded: (...a: any[]) => (store.markVoucherRefunded as any)(...a),
  bumpVoucherRequery: (...a: any[]) => (store.bumpVoucherRequery as any)(...a),
}));

const { applyVoucherVerdict } = await import("../vouchers/settle");

beforeEach(() => {
  txWrites.length = 0;
  events.length = 0;
  creditWallet = vi.fn(async () => {
    throw new Error("REFUNDED ON A VERDICT THAT MUST NOT REFUND");
  });
  claimBillRefund = vi.fn(async () => true);
  for (const fn of Object.values(store)) fn.mockClear();
  store.markVoucherIssued.mockResolvedValue(true as never);
  store.markVoucherFailed.mockResolvedValue(true as never);
});

const base = {
  orderId: 7,
  transactionId: 41,
  userId: "user-1",
  walletId: 3,
  amountPaid: 5000,
  source: "purchase" as const,
};

function verdict(v: string, extra: Record<string, unknown> = {}) {
  return {
    verdict: v,
    reason: `test ${v}`,
    statusCode: "00",
    order: null,
    ...extra,
  } as any;
}

describe("the verdicts that must never move money", () => {
  it.each(["PENDING", "INDETERMINATE"])("does not refund on %s", async (v) => {
    /*
     * The core safety property. Both verdicts mean the order may be real and unfinished, so the money
     * stays exactly where it is. `creditWallet` throws if reached.
     */
    const out = await applyVoucherVerdict({ ...base, classification: verdict(v) });
    expect(out.outcome).toBe(v === "PENDING" ? "pending" : "held");
    expect(creditWallet).not.toHaveBeenCalled();
    expect(store.markVoucherRefunded).not.toHaveBeenCalled();
    expect(store.markVoucherFailed).not.toHaveBeenCalled();
  });

  it("stamps the requery bookkeeping even when nothing else changes", async () => {
    /*
     * Not cosmetic. The sweep orders by `last_requery_at NULLS FIRST`, so a row examined and left
     * unstamped is picked first again next pass, for ever, starving every other pending order behind it.
     */
    await applyVoucherVerdict({ ...base, classification: verdict("PENDING") });
    expect(store.bumpVoucherRequery).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 7 }),
    );
  });

  it("does not mark the transaction completed while the outcome is unknown", async () => {
    // A `completed` transaction is swept by nothing. Leaving it `processing` is what keeps it findable.
    await applyVoucherVerdict({ ...base, classification: verdict("INDETERMINATE") });
    expect(txWrites.some((w) => w.status === "completed")).toBe(false);
  });
});

describe("the verdicts that do refund", () => {
  it.each(["FAILED", "NO_ATTEMPT"])("refunds on %s, exactly once, with the REFUND reference", async (v) => {
    creditWallet = vi.fn(async () => ({}) as any);

    const out = await applyVoucherVerdict({ ...base, classification: verdict(v) });

    expect(out.outcome).toBe("refunded");
    expect((out as any).refunded).toBe(true);
    expect(creditWallet).toHaveBeenCalledTimes(1);

    /*
     * `REFUND-<txId>` is not a label — it is the value the partial unique index
     * `uniq_bill_refund_ref` enforces, which is what stops a second credit at the database.
     */
    const [walletId, amount, , type, opts] = (creditWallet as any).mock.calls[0];
    expect(walletId).toBe(3);
    expect(amount).toBe(5000);
    expect(type).toBe("voucher_refund");
    expect(opts).toMatchObject({ gatewayReference: "REFUND-41" });
  });

  it("claims the row conditionally from 'processing' before crediting", async () => {
    /*
     * The race guard. A sweep, a webhook and a request can all decide the same row failed. Only the
     * caller whose conditional UPDATE matched may credit — an unconditional write would silently
     * delete the exactly-once guarantee.
     */
    creditWallet = vi.fn(async () => ({}) as any);
    await applyVoucherVerdict({ ...base, classification: verdict("FAILED") });
    expect(claimBillRefund).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: 41, fromStatus: "processing" }),
    );
  });

  it("does NOT credit when it loses the claim race", async () => {
    // Somebody else owns the refund. Crediting anyway is the double-refund this guard exists for.
    claimBillRefund = vi.fn(async () => false);
    const out = await applyVoucherVerdict({ ...base, classification: verdict("FAILED") });
    expect(creditWallet).not.toHaveBeenCalled();
    expect((out as any).refunded).toBe(true); // the winner is doing it
  });

  it("reports refunded=false and escalates when the credit itself fails", async () => {
    /*
     * The only voucher outcome where a customer is genuinely out of pocket, so it is the only one that
     * must page somebody. A silent false here would be a lost refund with a cheerful log line.
     */
    creditWallet = vi.fn(async () => {
      throw new Error("db down");
    });
    const out = await applyVoucherVerdict({ ...base, classification: verdict("NO_ATTEMPT") });
    expect((out as any).refunded).toBe(false);
    const alert = events.find((e) => e.type === "voucher_auto_refunded");
    expect(alert?.severity).toBe("high");
    expect(alert?.details).toMatch(/MANUAL ACTION REQUIRED/);
  });

  it("does not invent a wallet when the transaction has none", async () => {
    /*
     * A null source wallet cannot be guessed — picking one would be inventing a destination for real
     * money. It escalates instead.
     */
    const out = await applyVoucherVerdict({ ...base, walletId: null, classification: verdict("FAILED") });
    expect(creditWallet).not.toHaveBeenCalled();
    expect((out as any).refunded).toBe(false);
    expect(events.find((e) => e.type === "voucher_auto_refunded")?.severity).toBe("high");
  });

  it("keeps a successful refund at low severity, because it is self-correcting", async () => {
    creditWallet = vi.fn(async () => ({}) as any);
    await applyVoucherVerdict({ ...base, classification: verdict("FAILED") });
    // `undefined` means "use the type's default", which is `low` for this event.
    expect(events.find((e) => e.type === "voucher_auto_refunded")?.severity).toBeUndefined();
  });
});

describe("ISSUED stores the voucher and closes the transaction", () => {
  const issued = () =>
    verdict("ISSUED", {
      order: {
        orderNumber: "002104",
        reference: "VCH-41-A1B2C3",
        status: "COMPLETED",
        vouchers: [
          { code: "262256943944", pin: "4821", serial: 300002722, value: 5000, expiryDate: "2027-08-14T19:53:26Z" },
        ],
      },
    });

  it("passes the code and PIN to the one function that encrypts them", async () => {
    await applyVoucherVerdict({ ...base, classification: issued() });
    expect(store.markVoucherIssued).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 7, code: "262256943944", pin: "4821", serial: "300002722" }),
    );
  });

  it("marks the transaction completed and resolved", async () => {
    await applyVoucherVerdict({ ...base, classification: issued() });
    expect(txWrites.some((w) => w.status === "completed" && w.reconciliationStatus === "RESOLVED")).toBe(true);
  });

  it("never refunds an issued voucher", async () => {
    // The tripwire is still armed here, which is the point.
    const out = await applyVoucherVerdict({ ...base, classification: issued() });
    expect(out.outcome).toBe("issued");
    expect(creditWallet).not.toHaveBeenCalled();
  });

  it("holds rather than issuing when ISSUED arrives with no readable code", async () => {
    /*
     * The classifier promises a code before returning ISSUED. This is the belt-and-braces: indexing
     * `[0]` blindly would throw AFTER the debit, on the one path where everything went right.
     */
    const out = await applyVoucherVerdict({
      ...base,
      classification: verdict("ISSUED", { order: { status: "COMPLETED", vouchers: [] } }),
    });
    expect(out.outcome).toBe("held");
    expect(store.markVoucherIssued).not.toHaveBeenCalled();
    expect(creditWallet).not.toHaveBeenCalled();
  });

  it("is idempotent when another path already stored the voucher", async () => {
    // A sweep and a webhook can both arrive with the same code. The second must not be an error.
    store.markVoucherIssued.mockResolvedValue(false as never);
    const out = await applyVoucherVerdict({ ...base, classification: issued() });
    expect(out.outcome).toBe("issued");
  });
});

describe("float exhaustion is everybody's problem, not this customer's", () => {
  it("raises a critical alert and still refunds the customer in front of us", async () => {
    /*
     * `02` means OUR prepaid float is empty. Two separate duties: refund this person (nothing was
     * minted, so it is safe), and page an operator because every subsequent purchase fails identically.
     */
    creditWallet = vi.fn(async () => ({}) as any);
    const out = await applyVoucherVerdict({
      ...base,
      classification: verdict("NO_ATTEMPT", { statusCode: "02", floatExhausted: true }),
    });

    expect(out.outcome).toBe("refunded");
    expect(creditWallet).toHaveBeenCalledTimes(1);
    const alert = events.find((e) => e.type === "voucher_float_exhausted");
    expect(alert?.severity).toBe("critical");
    expect(alert?.details).toMatch(/until it is topped up/i);
  });

  it("does not raise the float alarm for ordinary refusals", async () => {
    // An alarm that fires on every declined purchase is an alarm that gets muted.
    creditWallet = vi.fn(async () => ({}) as any);
    await applyVoucherVerdict({ ...base, classification: verdict("FAILED") });
    expect(events.find((e) => e.type === "voucher_float_exhausted")).toBeUndefined();
  });
});
