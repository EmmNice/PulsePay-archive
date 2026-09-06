/**
 * The Swerv card-webhook simulator, and the guards that make a money event safe to simulate.
 *
 * ## Why this exists at all
 *
 * Three branches had never executed against a real delivery, because Swerv's sandbox cannot
 * trigger `card.transaction` or `card.charges` and their only self-service simulator is for
 * collection accounts we do not integrate:
 *
 *   · the WITHDRAW settlement — the ONLY authoritative confirmation a card withdrawal
 *     succeeded, and the thing that credits the customer's wallet
 *   · the decline-fee charge
 *   · a declined transaction, feeding the repeated-failure protective freeze
 *
 * Deferring those to the provider was the wrong call: Swerv gave us every discriminator, and
 * standard card webhooks are a STATIC `X-SWERV-SECRET` with no body signature, so a faithful
 * delivery is constructible with a secret we already hold.
 *
 * ## What these tests are really protecting
 *
 * `psbWebhookSimulator` refuses money events absolutely — "a tool that fabricates an inbound
 * credit is a tool that creates naira from nothing". This simulator DOES send a money event,
 * so the reasoning that makes it safe has to be enforced rather than merely written down:
 *
 *   1. production is refused outright
 *   2. it cannot run without the real webhook secret (fails closed)
 *   3. it cannot invent a withdrawal — the pending row is looked up, not passed in
 *   4. it cannot choose the amount or the correlation id — both come from that row
 *
 * Remove any one of those and this becomes a tool for crediting customers for money that never
 * moved. Each is asserted below.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ORIGINAL_ENV = { ...process.env };

/** A fetch double that records the request and returns our webhook's ack shape. */
function fetchSpy(status = 200, body: unknown = { received: true }) {
  return vi.fn(async (_url: unknown, _init: unknown) => ({
    status,
    json: async () => body,
  })) as unknown as typeof fetch;
}

/** Load the module with `isProduction` and the withdrawal lookup controlled. */
async function load(opts: {
  production?: boolean;
  pending?: {
    id: number;
    amount: string;
    providerTransactionId: string | null;
    providerRef?: string | null;
  } | null;
}) {
  vi.resetModules();
  vi.doMock("../env", () => ({ isProduction: opts.production ?? false }));
  const pendingWithdrawalForCard = vi.fn(async () => opts.pending ?? null);
  vi.doMock("../cards/withdrawal", () => ({ pendingWithdrawalForCard }));
  const mod = await import("../swervWebhookSimulator");
  return { ...mod, pendingWithdrawalForCard };
}

beforeEach(() => {
  process.env.SWERV_WEBHOOK_SECRET = "whsec_test";
  process.env.PORT = "5000";
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.resetModules();
  vi.restoreAllMocks();
});

const PENDING = {
  id: 42,
  amount: "10.00",
  providerTransactionId: "txn_real_1",
  providerRef: "ref_real_1",
};

describe("it refuses to run where a forged delivery would do damage", () => {
  it("refuses in production", async () => {
    /*
     * Not because settling a withdrawal is beyond an administrator, but because this writes a
     * row into card_webhook_events indistinguishable from a real Swerv delivery — and that
     * table is the evidence for "did the issuer tell us, and when".
     */
    const { simulateSwervCardWebhook, SwervSimulationRefused } = await load({
      production: true,
      pending: PENDING,
    });
    await expect(
      simulateSwervCardWebhook({ event: "withdraw_completed", cardId: "card_1" }),
    ).rejects.toBeInstanceOf(SwervSimulationRefused);
  });

  it("names the forged-evidence reason, not just 'not allowed'", async () => {
    const { simulateSwervCardWebhook } = await load({ production: true, pending: PENDING });
    const err = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
    }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/card_webhook_events|evidence/i);
  });

  it("refuses without the webhook secret, rather than sending an unauthenticated request", async () => {
    // Fails closed: the real endpoint would reject it, and a 401 from your own server invites
    // the assumption that the simulator is broken.
    delete process.env.SWERV_WEBHOOK_SECRET;
    const { simulateSwervCardWebhook, SwervSimulationRefused } = await load({ pending: PENDING });
    await expect(
      simulateSwervCardWebhook({ event: "decline_fee", cardId: "card_1" }),
    ).rejects.toBeInstanceOf(SwervSimulationRefused);
  });

  it("says the secret is the webhook's, not the API secret key", async () => {
    // The exact conflation Swerv warned about when they described the header.
    delete process.env.SWERV_WEBHOOK_SECRET;
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const err = await simulateSwervCardWebhook({ event: "decline_fee", cardId: "c" }).catch(
      (e: Error) => e,
    );
    expect((err as Error).message).toMatch(/not the API secret key/i);
  });
});

describe("it cannot invent a withdrawal", () => {
  it("refuses a settlement for a card with nothing pending", async () => {
    /*
     * THE load-bearing guard. Without it, this endpoint would credit a customer's wallet for a
     * withdrawal that never happened — which is precisely the capability the 9PSB simulator
     * refuses to have.
     */
    const { simulateSwervCardWebhook, SwervSimulationRefused } = await load({ pending: null });
    await expect(
      simulateSwervCardWebhook({ event: "withdraw_completed", cardId: "card_1" }),
    ).rejects.toBeInstanceOf(SwervSimulationRefused);
  });

  it("explains that inventing one would credit money that never moved", async () => {
    const { simulateSwervCardWebhook } = await load({ pending: null });
    const err = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
    }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/never moved/i);
  });

  it("refuses when the pending withdrawal has no issuer transaction id", async () => {
    /*
     * Swerv's correlation rule is `transaction_id` matching the withdraw response's
     * `transaction.id`. With no recorded id there is nothing to match, and fabricating one
     * would test a correlation that cannot happen in reality.
     */
    const { simulateSwervCardWebhook, SwervSimulationRefused } = await load({
      pending: { ...PENDING, providerTransactionId: null },
    });
    await expect(
      simulateSwervCardWebhook({ event: "withdraw_completed", cardId: "card_1" }),
    ).rejects.toBeInstanceOf(SwervSimulationRefused);
  });

  it("takes the amount and the correlation id from the pending row, not from arguments", async () => {
    /*
     * The caller cannot choose either. `amount` is accepted for the DECLINED event only, and
     * is ignored here — so a caller cannot inflate a settlement past what the card was debited.
     */
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const doFetch = fetchSpy();

    const result = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      amount: 999_999,
      fetchImpl: doFetch,
    });

    const data = (result.payload as any).data;
    expect(data.transaction_id).toBe("txn_real_1");
    // 10.00 major → 1000 minor. Not 999999.
    expect(data.amount).toBe(1000);
  });
});

describe("the payload matches what Swerv described", () => {
  it("sends the authoritative triple for a settlement: WITHDRAW / COMPLETED / DEBIT", async () => {
    // All three, because our handler refuses to confirm a settlement whose `type` is not DEBIT.
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const result = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      fetchImpl: fetchSpy(),
    });

    expect(result.payload.event).toBe("card.transaction");
    expect((result.payload as any).data).toMatchObject({
      category: "WITHDRAW",
      status: "COMPLETED",
      type: "DEBIT",
    });
  });

  it("sends FAILED for the refund branch, keeping type DEBIT", async () => {
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const result = await simulateSwervCardWebhook({
      event: "withdraw_failed",
      cardId: "card_1",
      fetchImpl: fetchSpy(),
    });
    expect((result.payload as any).data).toMatchObject({ status: "FAILED", type: "DEBIT" });
  });

  it("sends the decline fee with funding_source BUSINESS_WALLET", async () => {
    const { simulateSwervCardWebhook } = await load({ pending: null });
    const result = await simulateSwervCardWebhook({
      event: "decline_fee",
      cardId: "card_1",
      fetchImpl: fetchSpy(),
    });

    expect(result.payload.event).toBe("card.charges");
    expect((result.payload as any).data).toMatchObject({
      charge_type: "CARD_DECLINE_FEE",
      funding_source: "BUSINESS_WALLET",
    });
    // $0.50, the figure Swerv gave as an example, in the smallest unit.
    expect((result.payload as any).data.amount).toBe(50);
  });

  it("does NOT invent a source transaction on the charge", async () => {
    /*
     * Swerv have stated there is no source-transaction identifier on `card.charges` yet.
     * Inventing one would exercise the attribution branch that cannot fire in reality and hide
     * the branch that can — the one recording an unattributable provider cost and withholding
     * the customer's fee.
     */
    const { simulateSwervCardWebhook } = await load({ pending: null });
    const result = await simulateSwervCardWebhook({
      event: "decline_fee",
      cardId: "card_1",
      fetchImpl: fetchSpy(),
    });
    const data = (result.payload as any).data;
    for (const field of [
      "source_transaction_id",
      "origin_transaction_id",
      "originating_transaction_id",
      "source_reference",
    ]) {
      expect(data).not.toHaveProperty(field);
    }
  });

  it("puts amounts on the wire in the smallest unit", async () => {
    // The one dimension where being wrong is a 100x error, so it is converted here rather
    // than left to a caller.
    const { simulateSwervCardWebhook } = await load({ pending: null });
    const result = await simulateSwervCardWebhook({
      event: "transaction_declined",
      cardId: "card_1",
      amount: 12.34,
      fetchImpl: fetchSpy(),
    });
    expect((result.payload as any).data.amount).toBe(1234);
  });

  it("reports the idempotency basis Swerv specified, so a dedupe check is verifiable", async () => {
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const result = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      fetchImpl: fetchSpy(),
    });
    // event + transaction_id + status.
    expect(result.expectedIdempotencyBasis).toBe("card.transaction|txn_real_1|COMPLETED");
  });
});

describe("the delivery is indistinguishable from a real one except for the caller", () => {
  it("posts to our own webhook route over the loopback", async () => {
    /*
     * Loopback rather than the public hostname: it keeps the request inside this process
     * instead of depending on DNS and TLS to test our own handler, and it means the IP
     * allowlist sees a local address rather than a spoofable forwarded one.
     */
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const doFetch = fetchSpy();
    await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      fetchImpl: doFetch,
    });

    const [url, init] = (doFetch as any).mock.calls[0];
    expect(url).toBe("http://127.0.0.1:5000/api/webhooks/swerv");
    expect(init.method).toBe("POST");
  });

  it("carries a real X-SWERV-SECRET rather than bypassing authentication", async () => {
    // The whole point of going over HTTP: the shared-secret check, the idempotency mutex and
    // the claim/release semantics all run. Those are the parts most likely to be wrong.
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const doFetch = fetchSpy();
    await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      fetchImpl: doFetch,
    });

    const [, init] = (doFetch as any).mock.calls[0];
    expect(init.headers["x-swerv-secret"]).toBe("whsec_test");
  });

  it("returns the endpoint's status and body for inspection", async () => {
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const result = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      fetchImpl: fetchSpy(200, { received: true, status: "processed" }),
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ received: true });
  });

  it("survives a non-JSON response instead of throwing", async () => {
    const doFetch = vi.fn(async () => ({
      status: 500,
      json: async () => {
        throw new Error("not json");
      },
    })) as unknown as typeof fetch;

    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const result = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      fetchImpl: doFetch,
    });
    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ parseError: expect.any(String) });
  });
});


/**
 * ── The two decline branches, and why both need simulating ────────────────────
 *
 * Swerv charge us $0.50 for a declined transaction; PulsePay charges the customer $1.00
 * (`DEFAULT_FAILED_TXN_FEE_USD`). Whether that pass-through happens at all is decided by ONE
 * field: `charges` on the `card.transaction` payload.
 *
 *   · `charges` absent  → the failure stays UNKNOWN, no customer fee, PulsePay absorbs $0.50
 *   · `charges` > 0     → the failure is BILLABLE, and the customer is charged $1.00
 *
 * That is the only working route to a billable decline. The `card.charges` event cannot name
 * the transaction it charged for — Swerv have confirmed no field links the two — so the
 * correlation path is dark until they expose an originating id.
 *
 * The first version of this simulator sent no `charges` field at all, which meant the branch
 * that actually takes money from a customer was the one branch still untested. That is the
 * wrong half to leave uncovered.
 */
describe("a simulated decline can exercise both billability branches", () => {
  it("omits `charges` by default, leaving the failure unbilled", async () => {
    /*
     * Absent, not zero. The two mean different things to `determineBillability`: absent leaves
     * the failure UNKNOWN and costs the customer nothing, which is the correct direction to be
     * wrong in. Sending `charges: 0` would assert an absence of charge that Swerv did not.
     */
    const { simulateSwervCardWebhook } = await load({ pending: null });
    const result = await simulateSwervCardWebhook({
      event: "transaction_declined",
      cardId: "card_1",
      fetchImpl: fetchSpy(),
    });
    expect((result.payload as any).data).not.toHaveProperty("charges");
  });

  it("sends `charges` in the smallest unit when a provider fee is simulated", async () => {
    // $0.50 — the figure Swerv gave — as 50 minor units, the same convention as `amount`.
    const { simulateSwervCardWebhook } = await load({ pending: null });
    const result = await simulateSwervCardWebhook({
      event: "transaction_declined",
      cardId: "card_1",
      providerCharge: 0.5,
      fetchImpl: fetchSpy(),
    });
    expect((result.payload as any).data.charges).toBe(50);
  });

  it("treats a zero provider charge as no charge, not as a charge of zero", async () => {
    const { simulateSwervCardWebhook } = await load({ pending: null });
    const result = await simulateSwervCardWebhook({
      event: "transaction_declined",
      cardId: "card_1",
      providerCharge: 0,
      fetchImpl: fetchSpy(),
    });
    expect((result.payload as any).data).not.toHaveProperty("charges");
  });

  it("does not put `charges` on a withdrawal settlement", async () => {
    /*
     * Scoped to the decline. A `charges` field on a WITHDRAW settlement would be a different
     * claim — Swerv deduct any withdrawal fee from the proceeds rather than reporting it here —
     * and simulating one would invite the handler to bill a customer for withdrawing.
     */
    const { simulateSwervCardWebhook } = await load({ pending: PENDING });
    const result = await simulateSwervCardWebhook({
      event: "withdraw_completed",
      cardId: "card_1",
      providerCharge: 0.5,
      fetchImpl: fetchSpy(),
    });
    expect((result.payload as any).data).not.toHaveProperty("charges");
  });
});
