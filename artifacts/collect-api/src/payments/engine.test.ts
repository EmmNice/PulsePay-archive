/**
 * Payment engine tests.
 *
 * These check the ORDER of the gates and what each outcome does, which is the part
 * that cannot be verified by testing the gates individually. A correct set of gates
 * applied in the wrong order still credits money it should not.
 *
 * The store is a recording double. That is deliberate: what the engine must get right
 * is which calls it makes, in which order, and which it refrains from making — and
 * "refrains from" is the assertion that matters most. The SQL those calls turn into is
 * tested against a real Postgres in `dbRules.test.ts`, and migration 0005 enforces the
 * state machine independently, so a bug in the repository cannot produce an illegal
 * transition.
 */
import { describe, expect, it } from "vitest";
import { type PaymentStore, type AttributedPayment, processInboundCollection } from "./engine.js";
import type { CollectionProvider } from "../providers/CollectionProvider.js";
import type {
  Capability,
  InboundWebhookContext,
  NormalizedInboundEvent,
  ProviderResult,
  VerifiedCollection,
} from "../providers/types.js";
import { fromDecimalString } from "../money/index.js";

const ngn = (value: string) => fromDecimalString(value, "NGN");

interface Call {
  readonly method: string;
  readonly args: unknown;
}

function recordingStore(overrides: {
  firstDelivery?: boolean;
  attributed?: AttributedPayment | null;
} = {}): { store: PaymentStore; calls: Call[] } {
  const calls: Call[] = [];
  const log = (method: string, args: unknown) => {
    calls.push({ method, args });
  };
  const store: PaymentStore = {
    async recordDelivery(args) {
      log("recordDelivery", args);
      return { firstDelivery: overrides.firstDelivery ?? true };
    },
    async findPaymentForCollection(args) {
      log("findPaymentForCollection", args);
      return overrides.attributed === undefined ? attributedPayment() : overrides.attributed;
    },
    async creditCollection(args) {
      log("creditCollection", args);
    },
    async recordDecline(args) {
      log("recordDecline", args);
    },
    async recordDiscrepancy(args) {
      log("recordDiscrepancy", args);
    },
    async recordUnattributedInflow(args) {
      log("recordUnattributedInflow", args);
    },
    async markDeliveryProcessed(args) {
      log("markDeliveryProcessed", args);
    },
  };
  return { store, calls };
}

function attributedPayment(overrides: Partial<AttributedPayment> = {}): AttributedPayment {
  return {
    paymentId: 1,
    paymentPublicId: "pay_abc",
    transactionId: 11,
    businessId: 42,
    environment: "sandbox",
    expectedAmount: ngn("5000.00"),
    amountSource: "payment_amount",
    transactionStatus: "pending",
    ...overrides,
  };
}

function verifiedCollection(overrides: Partial<VerifiedCollection> = {}): VerifiedCollection {
  return {
    providerTransactionId: "4912345",
    reference: "PPC-abc",
    providerSessionRef: "SESSION",
    status: "successful",
    amount: ngn("5000.00"),
    amountCharged: ngn("5000.00"),
    providerFee: ngn("70.00"),
    method: "bank_transfer",
    paidAt: new Date("2026-08-18T12:00:00Z"),
    customerEmail: "payer@example.test",
    destinationAccountNumber: "7825036221",
    providerStatusRaw: "successful",
    declineReason: null,
    ...overrides,
  };
}

/**
 * A provider double.
 *
 * NOT a Flutterwave stand-in — it implements `CollectionProvider`, which is the whole
 * point of Phase 4's abstraction. The engine cannot tell the difference, and that is
 * the property being relied on.
 */
function providerDouble(behaviour: {
  authenticated?: boolean;
  event?: Partial<NormalizedInboundEvent>;
  verify?: ProviderResult<VerifiedCollection>;
  onVerify?: () => void;
}): CollectionProvider {
  const event: NormalizedInboundEvent = {
    kind: "collection.completed",
    providerEventId: "4912345",
    reference: "PPC-abc",
    providerSessionRef: "SESSION",
    reportedAmount: ngn("5000.00"),
    destinationAccountNumber: "7825036221",
    eventTypeRaw: "charge.completed",
    ...behaviour.event,
  };
  return {
    name: "flutterwave",
    environment: "sandbox",
    capabilities: () => new Set<Capability>(["collection.verify"]),
    supports: () => true,
    createVirtualAccount: async () => ({ outcome: "error", code: "x", message: "x", retryable: false }),
    verifyCollectionByProviderId: async () => {
      behaviour.onVerify?.();
      return behaviour.verify ?? { outcome: "success", value: verifiedCollection() };
    },
    verifyCollectionByReference: async () =>
      behaviour.verify ?? { outcome: "success", value: verifiedCollection() },
    listCollections: async () => ({ outcome: "error", code: "x", message: "x", retryable: false }),
    authenticateWebhook: () =>
      behaviour.authenticated === false
        ? { authenticated: false, reason: "Signature did not match." }
        : { authenticated: true },
    parseWebhook: () => event,
    acknowledgeWebhook: () => ({ status: "success" }),
    provisionMerchant: async () => ({ outcome: "error", code: "x", message: "x", retryable: false }),
    payoutAvailability: () => ({ ready: false, blockedReason: "Not configured." }),
    health: async () => ({
      provider: "flutterwave",
      environment: "sandbox",
      configured: true,
      reachable: true,
      detail: "Test double.",
      checkedAt: new Date(),
    }),
  };
}

const context: InboundWebhookContext = {
  headers: { "verif-hash": "x" },
  rawBody: "{}",
  parsedBody: { event: "charge.completed" },
};

const methodsCalled = (calls: Call[]) => calls.map((c) => c.method);

describe("gate 1, authentication", () => {
  it("rejects an unauthenticated delivery and persists nothing", async () => {
    /*
     * Nothing persisted, on purpose. An unauthenticated delivery is not evidence of
     * anything, and storing every one would hand an unauthenticated caller a way to
     * fill our tables.
     */
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      { provider: providerDouble({ authenticated: false }), store, environment: "sandbox" },
      context,
    );
    expect(result.outcome.kind).toBe("rejected");
    expect(calls).toEqual([]);
  });

  it("does not acknowledge an unauthenticated delivery", async () => {
    /*
     * The one case where we WANT the provider to keep retrying. If the failure is our
     * own misconfigured secret, those retries are what let a real payment through once
     * it is fixed — and our signature scheme is still unconfirmed (`FLW-WEBHOOK-SIG`).
     */
    const { store } = recordingStore();
    const result = await processInboundCollection(
      { provider: providerDouble({ authenticated: false }), store, environment: "sandbox" },
      context,
    );
    expect(result.acknowledge).toBe(false);
  });

  it("never verifies an unauthenticated delivery", async () => {
    // Otherwise an unauthenticated caller could drive outbound calls to the provider
    // with ids of their choosing.
    let verified = false;
    const { store } = recordingStore();
    await processInboundCollection(
      {
        provider: providerDouble({ authenticated: false, onVerify: () => (verified = true) }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(verified).toBe(false);
  });
});

describe("gate 2 and 3, deduplication and acknowledgement", () => {
  it("persists the raw delivery before verifying", async () => {
    /*
     * The ordering that matters. A provider that is not acknowledged promptly retries,
     * and retries arriving mid-verify turn one inflow into several concurrent credit
     * attempts. Persisting first means the acknowledgement never loses information: if
     * the process dies immediately after, the sweep still finds the delivery.
     */
    const { store, calls } = recordingStore();
    await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    expect(methodsCalled(calls)[0]).toBe("recordDelivery");
  });

  it("treats a redelivery as a duplicate, not an error", async () => {
    // Providers redeliver as a matter of course, and an alert on every retry is an
    // alert nobody reads.
    const { store, calls } = recordingStore({ firstDelivery: false });
    const result = await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    expect(result.outcome.kind).toBe("duplicate");
    expect(result.acknowledge).toBe(true);
    expect(methodsCalled(calls)).toEqual(["recordDelivery"]);
  });

  it("does not verify or credit a redelivery", async () => {
    let verified = false;
    const { store, calls } = recordingStore({ firstDelivery: false });
    await processInboundCollection(
      { provider: providerDouble({ onVerify: () => (verified = true) }), store, environment: "sandbox" },
      context,
    );
    expect(verified).toBe(false);
    expect(methodsCalled(calls)).not.toContain("creditCollection");
  });

  it("refuses a delivery with no provider transaction id before persisting it", async () => {
    /*
     * Such a delivery cannot be deduplicated at all, so accepting it would allow an
     * unbounded number of credits from replaying one body. The sweep is the safety net:
     * it reads the provider's own list and needs no delivery.
     */
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      { provider: providerDouble({ event: { providerEventId: "" } }), store, environment: "sandbox" },
      context,
    );
    expect(result.outcome.kind).toBe("rejected");
    expect(calls).toEqual([]);
  });

  it("acknowledges and ignores an event type it does not act on", async () => {
    // Acknowledged so the provider stops retrying something we will never act on.
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({
          event: { kind: "settlement.completed", eventTypeRaw: "settlement.completed" },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(result.outcome.kind).toBe("ignored");
    expect(result.acknowledge).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("attribution", () => {
  it("queues an inflow it cannot attribute rather than dropping it", async () => {
    /*
     * The money is real whether or not we can name its owner. The consumer platform
     * stops at a log line here, which means an unattributed inflow is discovered only
     * when somebody happens to reconcile.
     */
    const { store, calls } = recordingStore({ attributed: null });
    const result = await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    expect(result.outcome.kind).toBe("unattributed");
    expect(methodsCalled(calls)).toContain("recordUnattributedInflow");
    expect(result.acknowledge).toBe(true);
  });

  it("does not verify an inflow with no merchant", async () => {
    // Nothing useful comes of it, and a verify per unattributable delivery is a way to
    // be rate-limited by the provider.
    let verified = false;
    const { store } = recordingStore({ attributed: null });
    await processInboundCollection(
      {
        provider: providerDouble({ onVerify: () => (verified = true) }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(verified).toBe(false);
  });

  it("carries both attribution keys to the store", async () => {
    // Reference first, destination account as the fallback. A static virtual account
    // repeats its reference on every inflow, so the account number is what identifies
    // the merchant there.
    const { store, calls } = recordingStore();
    await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    const lookup = calls.find((c) => c.method === "findPaymentForCollection")!;
    expect(lookup.args).toMatchObject({
      reference: "PPC-abc",
      destinationAccountNumber: "7825036221",
    });
  });
});

describe("gate 4, verification", () => {
  it("concludes nothing when the verify does not answer", async () => {
    /*
     * THE MOST IMPORTANT NEGATIVE IN THIS FILE.
     *
     * Not failed — a timeout is our client giving up, not the provider declining. Not
     * credited either. The delivery stays open so the sweep retries it, and no state
     * change is made on the strength of a call that did not return.
     */
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({
          verify: { outcome: "indeterminate", reason: "Timed out after 30s.", reference: "PPC-abc" },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(result.outcome.kind).toBe("indeterminate");
    expect(methodsCalled(calls)).not.toContain("creditCollection");
    expect(methodsCalled(calls)).not.toContain("recordDecline");
  });

  it("keeps the reference needed to resolve an indeterminate outcome", async () => {
    // An indeterminate outcome that cannot be re-queried later is a lost payment with
    // extra words.
    const { store } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({
          verify: { outcome: "indeterminate", reason: "Timed out.", reference: "PPC-abc" },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    if (result.outcome.kind !== "indeterminate") throw new Error("expected indeterminate");
    expect(result.outcome.detail).toContain("PPC-abc");
  });

  it("does not credit when the verify errors", async () => {
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({
          verify: { outcome: "error", code: "provider_error", message: "upstream 500", retryable: true },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(result.outcome.kind).toBe("rejected");
    expect(methodsCalled(calls)).not.toContain("creditCollection");
  });
});

describe("gate 5, the match", () => {
  it("credits when everything agrees", async () => {
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    expect(result.outcome.kind).toBe("credited");
    if (result.outcome.kind === "credited") expect(result.outcome.amount.minor).toBe(500_000);
    expect(methodsCalled(calls)).toContain("creditCollection");
  });

  it("credits with provider_verified evidence, never anything weaker", async () => {
    // The evidence is what the database checks. Passing `merchant_intent` here would be
    // refused by migration 0005's trigger, so this assertion is the application half of
    // a guarantee the schema also enforces.
    const { store, calls } = recordingStore();
    await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    const credit = calls.find((c) => c.method === "creditCollection")!;
    expect(credit.args).toMatchObject({ evidence: "provider_verified" });
  });

  it("holds an overpayment without crediting or failing the payment", async () => {
    /*
     * The surplus is a payer's money sitting in our balance. Crediting the expected
     * amount would silently keep the difference; failing the payment would be false.
     * So the payment is left where it is and a human decides.
     */
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({
          verify: { outcome: "success", value: verifiedCollection({ amount: ngn("5100.00") }) },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(result.outcome.kind).toBe("held");
    if (result.outcome.kind === "held") expect(result.outcome.reason).toBe("overpaid");
    expect(methodsCalled(calls)).toContain("recordDiscrepancy");
    expect(methodsCalled(calls)).not.toContain("creditCollection");
    expect(methodsCalled(calls)).not.toContain("recordDecline");
  });

  it("records a hold with both amounts", async () => {
    // Both figures, not the difference: a record holding only the difference cannot be
    // re-derived once the expectation changes.
    const { store, calls } = recordingStore();
    await processInboundCollection(
      {
        provider: providerDouble({
          verify: { outcome: "success", value: verifiedCollection({ amount: ngn("4999.99") }) },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    const hold = calls.find((c) => c.method === "recordDiscrepancy")!;
    expect(hold.args).toMatchObject({
      kind: "underpaid",
      expectedAmount: { minor: 500_000, currency: "NGN" },
      actualAmount: { minor: 499_999, currency: "NGN" },
    });
  });

  it("records a decline, and only for a genuine decline", async () => {
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({
          verify: {
            outcome: "success",
            value: verifiedCollection({
              status: "failed",
              providerStatusRaw: "failed",
              declineReason: "Insufficient funds",
            }),
          },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(result.outcome.kind).toBe("declined");
    expect(methodsCalled(calls)).toContain("recordDecline");
  });

  it("writes nothing at all for a payment still in flight", async () => {
    /*
     * `pending` is not a decision. Recording a decline here would tell a merchant's
     * customer their payment failed when it may still succeed, and we would then have
     * to retract it.
     */
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({
          verify: {
            outcome: "success",
            value: verifiedCollection({ status: "pending", providerStatusRaw: "pending" }),
          },
        }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(result.outcome.kind).toBe("indeterminate");
    expect(methodsCalled(calls)).not.toContain("recordDecline");
    expect(methodsCalled(calls)).not.toContain("creditCollection");
  });

  it("credits the verified amount even when the delivery claimed a different one", async () => {
    /*
     * Withholding here would let anyone who can send us an authenticated-looking
     * delivery stop a merchant being paid. The verify is authoritative; the delivery is
     * not. The disagreement is recorded instead.
     */
    const { store, calls } = recordingStore();
    const result = await processInboundCollection(
      {
        provider: providerDouble({ event: { reportedAmount: ngn("900000.00") } }),
        store,
        environment: "sandbox",
      },
      context,
    );
    expect(result.outcome.kind).toBe("credited");
    if (result.outcome.kind === "credited") expect(result.outcome.amount.minor).toBe(500_000);
    const discrepancies = calls
      .filter((c) => c.method === "recordDiscrepancy")
      .map((c) => (c.args as { kind: string }).kind);
    expect(discrepancies).toContain("webhook_amount_disagrees_with_verify");
  });

  it("credits before it records the discrepancy", async () => {
    // Ordering, so a failure while writing the discrepancy cannot leave the merchant
    // uncredited for a disagreement that was never going to withhold the money.
    const { store, calls } = recordingStore();
    await processInboundCollection(
      {
        provider: providerDouble({ event: { reportedAmount: ngn("900000.00") } }),
        store,
        environment: "sandbox",
      },
      context,
    );
    const methods = methodsCalled(calls);
    expect(methods.indexOf("creditCollection")).toBeLessThan(methods.indexOf("recordDiscrepancy"));
  });
});

describe("a redelivery that slipped past gate 2", () => {
  it("does not credit an already-successful transaction twice", async () => {
    /*
     * Possible if a first attempt died between recording the delivery and completing
     * the credit: the delivery row exists, so gate 2 says "first" is false only for the
     * exact same event id — and a reconciliation sweep may have credited it meanwhile.
     * The state machine would answer `noop`; checking here means the engine does not
     * issue a transition it knows is unnecessary.
     */
    const { store, calls } = recordingStore({
      attributed: attributedPayment({ transactionStatus: "successful" }),
    });
    const result = await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    expect(result.outcome.kind).toBe("duplicate");
    expect(methodsCalled(calls)).not.toContain("creditCollection");
  });
});

describe("environment isolation", () => {
  it("holds a delivery whose payment belongs to the other environment", async () => {
    // Row-level security isolates the two in the database; this is the boundary
    // assertion that a sandbox delivery cannot credit a production payment.
    const { store, calls } = recordingStore({
      attributed: attributedPayment({ environment: "production" }),
    });
    const result = await processInboundCollection(
      { provider: providerDouble({}), store, environment: "sandbox" },
      context,
    );
    expect(result.outcome.kind).toBe("held");
    if (result.outcome.kind === "held") expect(result.outcome.reason).toBe("environment_mismatch");
    expect(methodsCalled(calls)).not.toContain("creditCollection");
  });
});

describe("the delivery record is always closed out", () => {
  it("says what happened, on every path that persisted it", async () => {
    /*
     * A delivery left open looks identical to one that is mid-processing, which makes
     * the reconciliation sweep unable to tell a crash from a hold. Every terminal path
     * records a status.
     */
    const cases: { name: string; provider: CollectionProvider; attributed?: AttributedPayment | null }[] = [
      { name: "credited", provider: providerDouble({}) },
      {
        name: "held",
        provider: providerDouble({
          verify: { outcome: "success", value: verifiedCollection({ amount: ngn("1.00") }) },
        }),
      },
      {
        name: "declined",
        provider: providerDouble({
          verify: {
            outcome: "success",
            value: verifiedCollection({ status: "failed", providerStatusRaw: "failed", declineReason: "no" }),
          },
        }),
      },
      {
        name: "indeterminate",
        provider: providerDouble({
          verify: { outcome: "indeterminate", reason: "Timed out.", reference: null },
        }),
      },
      { name: "unattributed", provider: providerDouble({}), attributed: null },
    ];

    for (const scenario of cases) {
      const { store, calls } = recordingStore(
        scenario.attributed === undefined ? {} : { attributed: scenario.attributed },
      );
      await processInboundCollection(
        { provider: scenario.provider, store, environment: "sandbox" },
        context,
      );
      expect(methodsCalled(calls), scenario.name).toContain("markDeliveryProcessed");
      const last = calls.filter((c) => c.method === "markDeliveryProcessed").at(-1)!;
      expect((last.args as { status: string }).status.length, scenario.name).toBeGreaterThan(0);
    }
  });
});
