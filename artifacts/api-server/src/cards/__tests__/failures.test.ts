/**
 * Recording failures, charging the fee, counting towards the freeze, and recovering
 * arrears when the customer funds their wallet.
 *
 * Runs against real Postgres (PGlite) because the guarantees under test ARE database
 * constraints: `UNIQUE (provider, provider_event_key)` is what stops a redelivered webhook
 * charging twice, and the conditional `recovered_at IS NULL` update is what stops two
 * concurrent credits recovering the same fee twice. Asserting those against a fake would
 * test the fake.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

/** The lifecycle state machine is exercised in its own suite. */
const transitions: Array<{ cardId: string; action: string; reason?: string }> = [];
let transitionShouldFail = false;
vi.mock("../lifecycle", () => ({
  async transition(req: { cardId: string; action: string; reason?: string }) {
    transitions.push({ cardId: req.cardId, action: req.action, reason: req.reason });
    if (transitionShouldFail) throw new Error("provider refused");
    // Reflect the freeze locally so the recovery tests see a frozen card.
    const status = req.action === "FREEZE" ? "frozen" : "active";
    await client.exec(
      `UPDATE virtual_cards SET status = '${status}', freeze_reason = ${
        req.action === "FREEZE" ? `'${req.reason}'` : "NULL"
      } WHERE card_id = '${req.cardId}'`,
    );
    return { cardId: req.cardId, status };
  },
}));

const securityEvents: string[] = [];
vi.mock("../../securityTelemetry", () => ({
  async logSecurityEvent(type: string) {
    securityEvents.push(type);
  },
  getClientIp: () => "127.0.0.1",
}));

/**
 * Captured notifications. Mocked rather than left live so the freeze message is assertable —
 * and so a test suite cannot enqueue a real push.
 */
const notifications: Array<{ userId: string; title: string; body: string; dedupeKey: string }> = [];
const notifiedKeys = new Set<string>();
let notifyShouldFail = false;
vi.mock("../../notifications/notifyUser", () => ({
  async notifyUser(input: { userId: string; title: string; body: string; dedupeKey: string }) {
    if (notifyShouldFail) throw new Error("push infrastructure down");
    /*
     * Honours `UNIQUE (dedupe_key)`, which is the real function's contract.
     *
     * A mock that appended unconditionally would pass whatever key the caller invented,
     * including one that changes on every call — so the "does not re-notify" test would be
     * measuring the mock rather than the dedupe key. Simulating the constraint is what makes
     * that test check the thing actually under our control: whether the key is STABLE for one
     * freeze.
     */
    if (notifiedKeys.has(input.dedupeKey)) {
      return { inAppWritten: false, queued: false, duplicate: true };
    }
    notifiedKeys.add(input.dedupeKey);
    notifications.push(input);
    return { inAppWritten: true, queued: true, duplicate: false };
  },
}));

const failures = await import("../failures.js");
const recovery = await import("../feeRecovery.js");

const USER = "user-1";
const CARD = "card_swerv_1";
/** fx_base_rate is left unset, so getFxConfig falls back to 1650. $1.00 → ₦1,650. */
const FEE_NGN = 1650;

async function resetDb() {
  await client.exec(`
    DROP TABLE IF EXISTS card_failures;
    DROP TABLE IF EXISTS transactions;
    DROP TABLE IF EXISTS card_settings;
    DROP TABLE IF EXISTS virtual_cards;
    DROP TABLE IF EXISTS wallets;
    DROP TABLE IF EXISTS users;

    CREATE TABLE users (id varchar PRIMARY KEY);
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      currency text DEFAULT 'NGN'
    );
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      card_id text NOT NULL UNIQUE,
      -- The consecutive-decline streak and its review escalation. Mirrors migrate_swerv.ts;
      -- NOT NULL DEFAULT 0 so the increment cannot evaluate to NULL and stall the streak.
      consecutive_declines integer NOT NULL DEFAULT 0,
      decline_review_required_at timestamp,
      masked_number text,
      currency text DEFAULT 'USD',
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      status text NOT NULL DEFAULT 'active',
      freeze_reason text,
      nsf_day integer NOT NULL DEFAULT 0,
      provider text,
      updated_at timestamp
    );
    CREATE TABLE card_settings (
      id serial PRIMARY KEY, key text NOT NULL UNIQUE, value text NOT NULL,
      description text, updated_at timestamp, updated_by text
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text,
      transfer_note text
    );
    -- The UNIQUE index below is the idempotency guarantee under test.
    CREATE TABLE card_failures (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      provider_event_key text NOT NULL,
      provider_reference text,
      provider_reason text,
      category text NOT NULL,
      billability text NOT NULL,
      counts_towards_protection boolean NOT NULL DEFAULT false,
      amount numeric(14,4),
      currency text,
      merchant_name text,
      provider_charge_amount numeric(14,4),
      customer_fee_usd numeric(10,2),
      fee_transaction_id integer,
      outstanding_fee_ngn numeric(14,2),
      recovered_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX card_failures_provider_event_idx
      ON card_failures (provider, provider_event_key);

    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '50000.00');
    INSERT INTO virtual_cards (user_id, card_id, masked_number, currency, balance, status, provider)
      VALUES ('${USER}', '${CARD}', '•••• 4242', 'USD', '10.00', 'active', 'swerv');
  `);
}

async function rows(sql: string): Promise<Record<string, unknown>[]> {
  return (await client.query(sql)).rows as Record<string, unknown>[];
}
async function walletBalance(): Promise<number> {
  const [w] = await rows(`SELECT balance FROM wallets WHERE user_id = '${USER}'`);
  return parseFloat(String(w.balance));
}

/** A billable insufficient-funds decline — the one that counts. */
function billableNsf(key: string) {
  return {
    cardId: CARD,
    provider: "swerv",
    providerEventKey: key,
    providerReason: "Insufficient funds",
    amount: 12.5,
    currency: "USD",
    merchantName: "Google Inc",
    providerCharges: 0.5,
  };
}

beforeAll(resetDb);
beforeEach(async () => {
  await resetDb();
  transitions.length = 0;
  securityEvents.length = 0;
  transitionShouldFail = false;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

// ── Recording and the fee ────────────────────────────────────────────────────

describe("recording a failure", () => {
  it("records the classification and charges the fee when Swerv confirms billability", async () => {
    const result = await failures.recordCardFailure(billableNsf("ref_1"));

    expect(result).not.toBeNull();
    expect(result!.recorded).toBe(true);
    expect(result!.category).toBe("INSUFFICIENT_FUNDS");
    expect(result!.billability).toBe("BILLABLE");
    expect(result!.feeChargedUsd).toBe(1);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);

    const [row] = await rows("SELECT * FROM card_failures");
    expect(row.category).toBe("INSUFFICIENT_FUNDS");
    expect(row.counts_towards_protection).toBe(true);
    expect(parseFloat(String(row.customer_fee_usd))).toBe(1);
    expect(row.outstanding_fee_ngn).toBeNull();
  });

  it("writes a ledger row for the fee", async () => {
    await failures.recordCardFailure(billableNsf("ref_1"));
    const [txn] = await rows(`SELECT * FROM transactions WHERE type = 'card_failed_txn_fee'`);
    expect(parseFloat(String(txn.amount))).toBe(FEE_NGN);
    expect(txn.direction).toBe("DEBIT");
    expect(String(txn.note)).toContain("$1.00");
  });

  it("does NOT charge when Swerv gave no charge evidence", async () => {
    // The central rule: a webhook marked failed is not confirmation of a charge.
    const result = await failures.recordCardFailure({
      ...billableNsf("ref_1"),
      providerCharges: null,
    });

    expect(result!.billability).toBe("UNKNOWN");
    expect(result!.feeChargedUsd).toBeNull();
    expect(await walletBalance()).toBe(50000);
  });

  it("does NOT charge for a timeout, even with a reported charge", async () => {
    const result = await failures.recordCardFailure({
      ...billableNsf("ref_1"),
      providerReason: "Request timed out",
      providerCharges: 0.5,
    });
    expect(result!.category).toBe("TIMEOUT");
    expect(result!.billability).toBe("NOT_BILLABLE");
    expect(await walletBalance()).toBe(50000);
  });

  it("does NOT count a non-insufficient-funds failure towards the freeze", async () => {
    const result = await failures.recordCardFailure({
      ...billableNsf("ref_1"),
      providerReason: "Invalid card details",
    });
    expect(result!.counted).toBe(false);
    const [row] = await rows("SELECT * FROM card_failures");
    expect(row.counts_towards_protection).toBe(false);
  });

  it("returns null for a card PulsePay has never seen", async () => {
    expect(await failures.recordCardFailure(billableNsf("ref_1"))).not.toBeNull();
    expect(
      await failures.recordCardFailure({ ...billableNsf("ref_2"), cardId: "card_unknown" }),
    ).toBeNull();
  });

  it("gives the customer a message matching the real reason", async () => {
    const fraud = await failures.recordCardFailure({
      ...billableNsf("ref_1"),
      providerReason: "Suspected fraud",
    });
    expect(fraud!.customerMessage.toLowerCase()).not.toContain("balance");
    expect(fraud!.customerMessage.toLowerCase()).toMatch(/security|precaution/);
  });
});

describe("idempotency", () => {
  it("charges the fee once for a redelivered webhook", async () => {
    await failures.recordCardFailure(billableNsf("ref_1"));
    const second = await failures.recordCardFailure(billableNsf("ref_1"));

    expect(second!.recorded).toBe(false);
    expect(second!.feeChargedUsd).toBeNull();
    expect(await rows("SELECT * FROM card_failures")).toHaveLength(1);
    expect(await rows(`SELECT * FROM transactions WHERE type = 'card_failed_txn_fee'`)).toHaveLength(1);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
  });

  it("charges once when two deliveries race, because the index decides", async () => {
    await Promise.all([
      failures.recordCardFailure(billableNsf("ref_1")),
      failures.recordCardFailure(billableNsf("ref_1")),
    ]);
    expect(await rows("SELECT * FROM card_failures")).toHaveLength(1);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
  });

  it("treats distinct references as distinct failures", async () => {
    await failures.recordCardFailure(billableNsf("ref_1"));
    await failures.recordCardFailure(billableNsf("ref_2"));
    expect(await rows("SELECT * FROM card_failures")).toHaveLength(2);
    expect(await walletBalance()).toBe(50000 - FEE_NGN * 2);
  });
});

describe("arrears when the wallet cannot cover the fee", () => {
  beforeEach(async () => {
    await client.exec(`UPDATE wallets SET balance = '100.00' WHERE user_id = '${USER}'`);
  });

  it("records the fee as outstanding rather than overdrawing the wallet", async () => {
    const result = await failures.recordCardFailure(billableNsf("ref_1"));

    expect(result!.feeChargedUsd).toBeNull();
    expect(result!.outstandingNgn).toBe(FEE_NGN);
    expect(await walletBalance()).toBe(100);

    const [row] = await rows("SELECT * FROM card_failures");
    expect(parseFloat(String(row.outstanding_fee_ngn))).toBe(FEE_NGN);
    expect(row.recovered_at).toBeNull();
  });

  it("reports the total owed", async () => {
    await failures.recordCardFailure(billableNsf("ref_1"));
    await failures.recordCardFailure(billableNsf("ref_2"));
    expect(await failures.outstandingFailureFeesNgn(USER)).toBe(FEE_NGN * 2);
  });
});

// ── Billability promotion (the reconciliation path) ──────────────────────────

describe("promoting an unknown failure once Swerv confirms the charge", () => {
  it("charges the fee only when the confirmation arrives", async () => {
    await failures.recordCardFailure({ ...billableNsf("ref_1"), providerCharges: null });
    expect(await walletBalance()).toBe(50000);

    const promoted = await failures.confirmFailureBillable({
      provider: "swerv",
      providerEventKey: "ref_1",
      chargeAmount: 0.5,
    });

    expect(promoted.promoted).toBe(true);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
    const [row] = await rows("SELECT * FROM card_failures");
    expect(row.billability).toBe("BILLABLE");
    expect(row.counts_towards_protection).toBe(true);
  });

  it("promotes when the charge event names the reference rather than the transaction id", async () => {
    /*
     * `confirmFailureBillable` matches on either identifier recorded on the failure.
     *
     * This was originally justified by not knowing whether a `card.charges` event would name a
     * transaction by its id or its reference. Swerv answered that on 2026-08-31: it names
     * neither, and the webhook no longer passes that event's own reference in here — see
     * `swervWebhook.test.ts` "never promotes a failure from a decline fee that does not name its
     * source transaction" for the collision that made the old behaviour unsafe.
     *
     * Matching on either is still correct for the identifier Swerv have said they intend to
     * expose, since it could plausibly arrive as either. What this test pins is that the
     * function resolves a failure by its `provider_reference` when given one — the caller's job
     * is to only ever supply an identifier that genuinely names the declined transaction.
     */
    await failures.recordCardFailure({
      ...billableNsf("swerv_txn_1"),
      providerReference: "swerv_ref_1",
      providerCharges: null,
    });
    expect(await walletBalance()).toBe(50000);

    const promoted = await failures.confirmFailureBillable({
      provider: "swerv",
      // The charge event only knew the reference.
      providerEventKey: "swerv_ref_1",
      chargeAmount: 0.5,
    });

    expect(promoted.promoted).toBe(true);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
  });

  it("promotes when the charge event names the transaction id", async () => {
    await failures.recordCardFailure({
      ...billableNsf("swerv_txn_1"),
      providerReference: "swerv_ref_1",
      providerCharges: null,
    });

    const promoted = await failures.confirmFailureBillable({
      provider: "swerv",
      providerEventKey: "swerv_txn_1",
      chargeAmount: 0.5,
    });

    expect(promoted.promoted).toBe(true);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
  });

  it("promotes once even though both identifiers would match", async () => {
    await failures.recordCardFailure({
      ...billableNsf("swerv_txn_1"),
      providerReference: "swerv_ref_1",
      providerCharges: null,
    });
    await failures.confirmFailureBillable({ provider: "swerv", providerEventKey: "swerv_txn_1" });
    await failures.confirmFailureBillable({ provider: "swerv", providerEventKey: "swerv_ref_1" });
    // One fee, not two.
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
  });

  it("does not promote another provider's failure sharing an identifier", async () => {
    await failures.recordCardFailure({
      ...billableNsf("shared_id"),
      providerReference: "shared_id",
      providerCharges: null,
    });
    const promoted = await failures.confirmFailureBillable({
      provider: "allawee",
      providerEventKey: "shared_id",
    });
    expect(promoted.promoted).toBe(false);
    expect(await walletBalance()).toBe(50000);
  });

  it("promotes once, so two charge events apply one fee", async () => {
    await failures.recordCardFailure({ ...billableNsf("ref_1"), providerCharges: null });
    await failures.confirmFailureBillable({ provider: "swerv", providerEventKey: "ref_1" });
    const second = await failures.confirmFailureBillable({
      provider: "swerv",
      providerEventKey: "ref_1",
    });

    expect(second.promoted).toBe(false);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
  });

  it("does nothing for an already-billable failure", async () => {
    await failures.recordCardFailure(billableNsf("ref_1"));
    const promoted = await failures.confirmFailureBillable({
      provider: "swerv",
      providerEventKey: "ref_1",
    });
    expect(promoted.promoted).toBe(false);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
  });

  it("does nothing for an unknown reference", async () => {
    const promoted = await failures.confirmFailureBillable({
      provider: "swerv",
      providerEventKey: "never_seen",
    });
    expect(promoted.promoted).toBe(false);
  });
});

// ── The threshold freeze ─────────────────────────────────────────────────────

describe("the repeated-failure freeze", () => {
  /*
   * ── Rewritten: the freeze is now on the FIRST eligible decline ───────────────
   *
   * This required two declines to pass without a freeze and the third to trigger it. That was
   * right when the only measure was a rolling window, and it is now the wrong requirement.
   *
   * The protection exists to stop a merchant retrying a subscription against an empty card,
   * and every retry costs a provider decline fee. Waiting for a third strike meant paying for
   * two declines that were entirely predictable after the first — the balance was empty and
   * nothing about it had changed.
   *
   * Safe to be this eager only because of WHAT counts: `eligibleCategories` defaults to
   * `INSUFFICIENT_FUNDS` alone, so a timeout, an unsupported merchant, a mistyped CVV or one
   * of PulsePay's own outages cannot reach here. The test below ("does not freeze for
   * ineligible categories") is the one that holds that line, and it is why freezing on the
   * first decline is a protection rather than a hair trigger.
   *
   * The freeze is also reversible and announced: it clears when the customer tops up, and the
   * notification says so.
   */
  it("freezes on the FIRST eligible billable failure", async () => {
    const first = await failures.recordCardFailure(billableNsf("ref_1"));

    expect(first!.frozen).toBe(true);
    expect(transitions).toEqual([
      { cardId: CARD, action: "FREEZE", reason: "REPEATED_FAILED_TRANSACTIONS" },
    ]);
  });

  it("escalates to admin review at the third consecutive decline, and does not terminate", async () => {
    /*
     * The second escalation, and deliberately NOT termination.
     *
     * A frozen card still attracts the maintenance fee — `frozen` is in
     * `MAINTENANCE_ELIGIBLE_STATUSES`, `terminated` is not — so terminating here would destroy
     * the recurring revenue on the card to avoid declines PulsePay already nets a margin on,
     * and would take the stored PAN and the customer's merchant tokens with it. Freezing
     * already stopped the retry loop, which is the actual harm.
     */
    await failures.recordCardFailure(billableNsf("rv_1"));
    await failures.recordCardFailure(billableNsf("rv_2"));
    await failures.recordCardFailure(billableNsf("rv_3"));

    const [card] = await client.query<{
      consecutive_declines: number;
      decline_review_required_at: string | null;
    }>(`SELECT consecutive_declines, decline_review_required_at FROM virtual_cards WHERE card_id = '${CARD}'`)
      .then((r: any) => r.rows);

    expect(card.consecutive_declines).toBe(3);
    expect(card.decline_review_required_at).not.toBeNull();
    // Never terminated by this path — that is a human's decision.
    expect(transitions.some((t) => t.action === "TERMINATE")).toBe(false);
  });

  it("a successful funding clears the streak and the outstanding review", async () => {
    /*
     * The reset, and the reason the counter lives on the card rather than being derived from
     * `card_failures`: no query over failures and no amount of elapsed time can see a top-up.
     *
     * The review flag clears with it, because it was raised for a card that kept declining
     * with nothing changing — and money arriving IS the change. A stale flag in an operator's
     * queue trains them to ignore the queue.
     */
    await failures.recordCardFailure(billableNsf("rs_1"));
    await failures.recordCardFailure(billableNsf("rs_2"));
    await failures.recordCardFailure(billableNsf("rs_3"));

    await failures.resetConsecutiveDeclines(CARD);

    const [card] = await client.query<{
      consecutive_declines: number;
      decline_review_required_at: string | null;
    }>(`SELECT consecutive_declines, decline_review_required_at FROM virtual_cards WHERE card_id = '${CARD}'`)
      .then((r: any) => r.rows);

    expect(card.consecutive_declines).toBe(0);
    expect(card.decline_review_required_at).toBeNull();
  });

  it("freezes for three unconfirmed insufficient-funds failures, and charges for none of them", async () => {
    /*
     * This assertion was inverted on purpose. It used to require that three UNCONFIRMED
     * failures did NOT freeze the card.
     *
     * That rule depended on `UNKNOWN` being a temporary state that a later `card.charges`
     * event would promote. Swerv confirmed on 2026-08-31 that the event carries no
     * identifier for the declined transaction, so the promotion cannot happen — which meant
     * the freeze was gated on evidence that would never arrive, and the repeated-failure
     * protection silently never fired for the ordinary case.
     *
     * The requirement it was written for — "do not freeze a card merely because it has three
     * unrelated failures" — is still honoured, and by the mechanism that actually expresses
     * it: the eligible-category list. Three unrelated technical errors still do not freeze
     * anything; the test below this one proves that. Three declines for the same funding
     * reason do, which is what the control is for.
     *
     * The money half is unchanged and is asserted here too: no fee is charged for any of
     * them, because none was confirmed billable.
     */
    const results = [];
    for (const key of ["ref_1", "ref_2", "ref_3"]) {
      results.push(await failures.recordCardFailure({ ...billableNsf(key), providerCharges: null }));
    }

    /*
     * The freeze lands on the FIRST of them now, so the transition list is asserted by its
     * first entry rather than by being exactly one long. The later declines re-run the freeze
     * against an already-frozen card, which the real `lifecycle.transition` refuses and this
     * suite's mock allows — so the COUNT here is an artefact of the mock, not behaviour worth
     * pinning. What matters is that it froze, and froze for the right reason.
     */
    expect(transitions[0]).toEqual({
      cardId: CARD,
      action: "FREEZE",
      reason: "REPEATED_FAILED_TRANSACTIONS",
    });
    // Protected, but not billed: every one of them stayed UNKNOWN and cost the customer nothing.
    for (const r of results) {
      expect(r!.billability).toBe("UNKNOWN");
      expect(r!.feeChargedUsd).toBeNull();
    }
  });

  it("does not freeze for three unrelated technical errors", async () => {
    await failures.recordCardFailure({
      ...billableNsf("ref_1"),
      providerReason: "Request timed out",
    });
    await failures.recordCardFailure({
      ...billableNsf("ref_2"),
      providerReason: "Invalid card details",
    });
    await failures.recordCardFailure({
      ...billableNsf("ref_3"),
      providerReason: "Unsupported merchant",
    });
    expect(transitions).toHaveLength(0);
  });

  it("uses the configured threshold", async () => {
    await client.exec(
      `INSERT INTO card_settings (key, value) VALUES ('card_failure_protection_threshold', '2')`,
    );
    await failures.recordCardFailure(billableNsf("ref_1"));
    const second = await failures.recordCardFailure(billableNsf("ref_2"));
    expect(second!.frozen).toBe(true);
  });

  it("ignores failures older than the configured window", async () => {
    /*
     * Rewritten to isolate the WINDOW measure, which is what this test is about.
     *
     * There are now two triggers and they catch different shapes. The streak catches a
     * merchant retrying against an empty card — the expensive case, stopped immediately. The
     * window catches a card declining repeatedly across separate top-ups, where the streak
     * keeps resetting and would never fire.
     *
     * So the streak has to be cleared before the window can be tested at all: with it intact
     * the third decline freezes on the streak regardless of how old the rows are, and this
     * test would be measuring the wrong trigger. Clearing it is also exactly what a top-up
     * does, which makes the scenario a real one — two declines, a top-up, and a third decline
     * long enough afterwards that the window has moved past the first two.
     */
    await failures.recordCardFailure(billableNsf("ref_1"));
    await failures.recordCardFailure(billableNsf("ref_2"));

    // Age the first two out of the window, and clear the streak as a funding would.
    await client.exec(`UPDATE card_failures SET created_at = now() - interval '48 hours'`);
    await failures.resetConsecutiveDeclines(CARD);
    transitions.length = 0;

    // Raise the freeze threshold above one so the streak alone cannot trigger it, leaving the
    // window as the only measure under test.
    await client.exec(
      `INSERT INTO card_settings (key, value) VALUES ('card_failure_freeze_after_declines', '3')`,
    );

    const third = await failures.recordCardFailure(billableNsf("ref_3"));

    expect(third!.frozen).toBe(false);
    expect(transitions).toHaveLength(0);
  });

  it("can be disabled entirely with an empty category list", async () => {
    await client.exec(
      `INSERT INTO card_settings (key, value) VALUES ('card_failure_protection_categories', 'none')`,
    );
    for (const key of ["ref_1", "ref_2", "ref_3", "ref_4"]) {
      await failures.recordCardFailure(billableNsf(key));
    }
    expect(transitions).toHaveLength(0);
  });

  it("still records the failure when the freeze itself fails", async () => {
    transitionShouldFail = true;
    for (const key of ["ref_1", "ref_2"]) await failures.recordCardFailure(billableNsf(key));
    const third = await failures.recordCardFailure(billableNsf("ref_3"));

    expect(third!.frozen).toBe(false);
    expect(third!.recorded).toBe(true);
    expect(await rows("SELECT * FROM card_failures")).toHaveLength(3);
  });
});

describe("fraud goes straight to security review", () => {
  it("freezes immediately with the fraud reason, on the first occurrence", async () => {
    const result = await failures.recordCardFailure({
      ...billableNsf("ref_1"),
      providerReason: "Suspected fraud",
      providerCharges: null,
    });

    expect(result!.securityReview).toBe(true);
    expect(result!.counted).toBe(false);
    expect(transitions).toEqual([{ cardId: CARD, action: "FREEZE", reason: "FRAUD_ENGINE" }]);
    expect(securityEvents).toContain("card_fraud_decline");
  });

  it("never charges the customer for a fraud decline", async () => {
    await failures.recordCardFailure({
      ...billableNsf("ref_1"),
      providerReason: "Suspected fraud",
      providerCharges: 0.5,
    });
    expect(await walletBalance()).toBe(50000);
  });
});

// ── Fee recovery on funding ─────────────────────────────────────────────────

describe("recovering arrears when the customer funds their wallet", () => {
  beforeEach(async () => {
    // Two unpaid fees and a card frozen for them.
    await client.exec(`UPDATE wallets SET balance = '0.00' WHERE user_id = '${USER}'`);
    await client.exec(`
      INSERT INTO card_failures
        (card_id, user_id, provider, provider_event_key, category, billability,
         counts_towards_protection, customer_fee_usd, outstanding_fee_ngn)
      VALUES
        ('${CARD}', '${USER}', 'swerv', 'ref_a', 'INSUFFICIENT_FUNDS', 'BILLABLE', true, '1.00', '${FEE_NGN}'),
        ('${CARD}', '${USER}', 'swerv', 'ref_b', 'INSUFFICIENT_FUNDS', 'BILLABLE', true, '1.00', '${FEE_NGN}');
      UPDATE virtual_cards SET status = 'frozen', freeze_reason = 'REPEATED_FAILED_TRANSACTIONS'
        WHERE card_id = '${CARD}';
    `);
  });

  it("recovers everything owed and restores the card", async () => {
    await client.exec(`UPDATE wallets SET balance = '10000.00' WHERE user_id = '${USER}'`);

    const result = await recovery.recoverOutstandingCardFees(USER);

    expect(result.recoveredNgn).toBe(FEE_NGN * 2);
    expect(result.remainingNgn).toBe(0);
    expect(result.settledCount).toBe(2);
    expect(result.restoredCardIds).toEqual([CARD]);
    expect(await walletBalance()).toBe(10000 - FEE_NGN * 2);

    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD}'`);
    expect(card.status).toBe("active");
    expect(transitions).toContainEqual({ cardId: CARD, action: "UNFREEZE", reason: undefined });
  });

  it("writes a distinct ledger type so the collection is visible separately", async () => {
    await client.exec(`UPDATE wallets SET balance = '10000.00' WHERE user_id = '${USER}'`);
    await recovery.recoverOutstandingCardFees(USER);

    const txns = await rows(`SELECT * FROM transactions WHERE type = 'card_fee_recovery'`);
    expect(txns).toHaveLength(2);
    expect(txns[0].direction).toBe("DEBIT");
  });

  it("recovers partially when the wallet covers only some of the debt", async () => {
    // Partial progress is better than all-or-nothing.
    await client.exec(`UPDATE wallets SET balance = '${FEE_NGN}.00' WHERE user_id = '${USER}'`);

    const result = await recovery.recoverOutstandingCardFees(USER);

    expect(result.settledCount).toBe(1);
    expect(result.remainingNgn).toBe(FEE_NGN);
    expect(await walletBalance()).toBe(0);
    // Still frozen — the debt is not cleared.
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD}'`);
    expect(card.status).toBe("frozen");
  });

  it("recovers nothing and stays frozen when the wallet is empty", async () => {
    const result = await recovery.recoverOutstandingCardFees(USER);
    expect(result.recoveredNgn).toBe(0);
    expect(result.restoredCardIds).toEqual([]);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD}'`);
    expect(card.status).toBe("frozen");
  });

  it("recovers each fee once when two credits race", async () => {
    // The conditional `recovered_at IS NULL` update is the claim.
    await client.exec(`UPDATE wallets SET balance = '10000.00' WHERE user_id = '${USER}'`);

    await Promise.all([
      recovery.recoverOutstandingCardFees(USER),
      recovery.recoverOutstandingCardFees(USER),
    ]);

    expect(await walletBalance()).toBe(10000 - FEE_NGN * 2);
    expect(
      await rows(`SELECT * FROM transactions WHERE type = 'card_fee_recovery'`),
    ).toHaveLength(2);
  });

  it("is a no-op when nothing is owed", async () => {
    await client.exec(`DELETE FROM card_failures`);
    await client.exec(`UPDATE wallets SET balance = '10000.00' WHERE user_id = '${USER}'`);
    const result = await recovery.recoverOutstandingCardFees(USER);
    expect(result.recoveredNgn).toBe(0);
    expect(await walletBalance()).toBe(10000);
  });

  it("never throws, so a recovery problem cannot fail a completed top-up", async () => {
    await client.exec(`DROP TABLE card_failures`);
    await expect(recovery.recoverOutstandingCardFees(USER)).resolves.toMatchObject({
      recoveredNgn: 0,
    });
  });
});

describe("a security freeze is NOT cleared by paying", () => {
  it.each(["FRAUD_ENGINE", "ADMIN_RISK", "DEVICE_COMPROMISE", "PIN_LOCKOUT", "ISSUER"])(
    "leaves a card frozen for %s alone, however much is paid",
    async (reason) => {
      // Paying a fee must never be a route around a security hold.
      await client.exec(`UPDATE wallets SET balance = '10000.00' WHERE user_id = '${USER}'`);
      await client.exec(`
        INSERT INTO card_failures
          (card_id, user_id, provider, provider_event_key, category, billability,
           counts_towards_protection, customer_fee_usd, outstanding_fee_ngn)
        VALUES ('${CARD}', '${USER}', 'swerv', 'ref_z', 'INSUFFICIENT_FUNDS', 'BILLABLE', true, '1.00', '${FEE_NGN}');
        UPDATE virtual_cards SET status = 'frozen', freeze_reason = '${reason}' WHERE card_id = '${CARD}';
      `);

      const result = await recovery.recoverOutstandingCardFees(USER);

      // The debt IS collected — the customer owes it either way.
      expect(result.recoveredNgn).toBe(FEE_NGN);
      // But the card stays frozen.
      expect(result.restoredCardIds).toEqual([]);
      const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD}'`);
      expect(card.status).toBe("frozen");
      expect(transitions.filter((t) => t.action === "UNFREEZE")).toHaveLength(0);
    },
  );

  it("does not unfreeze a customer's own freeze", async () => {
    // Theirs to lift; silently unfreezing would override a deliberate choice.
    await client.exec(`UPDATE wallets SET balance = '10000.00' WHERE user_id = '${USER}'`);
    await client.exec(
      `UPDATE virtual_cards SET status = 'frozen', freeze_reason = 'CUSTOMER' WHERE card_id = '${CARD}'`,
    );
    const result = await recovery.recoverOutstandingCardFees(USER);
    expect(result.restoredCardIds).toEqual([]);
  });

  it("does clear an NSF freeze, which is arrears", async () => {
    await client.exec(`UPDATE wallets SET balance = '10000.00' WHERE user_id = '${USER}'`);
    await client.exec(
      `UPDATE virtual_cards SET status = 'frozen', freeze_reason = 'NSF', nsf_day = 7 WHERE card_id = '${CARD}'`,
    );
    await client.exec(`DELETE FROM card_failures`);

    const result = await recovery.recoverOutstandingCardFees(USER);

    expect(result.restoredCardIds).toEqual([CARD]);
    const [card] = await rows(`SELECT * FROM virtual_cards WHERE card_id = '${CARD}'`);
    expect(card.status).toBe("active");
    // The NSF counter is reset so the cron does not resume the schedule mid-way.
    expect(Number(card.nsf_day)).toBe(0);
  });
});

describe("which credits trigger recovery", () => {
  it.each(["funding", "card_funding", "credit", "topup"])("treats %o as funding", (type) => {
    expect(recovery.isCustomerFundingType(type)).toBe(true);
  });

  it.each([
    "card_issuance_refund",
    "reversal",
    "bill_refund",
    "card_withdrawal",
    "referral_bonus",
    null,
    undefined,
  ])("does not treat %o as funding", (type) => {
    // A refund of our own fee or a referral bonus should not be immediately swallowed by
    // arrears recovery — the customer did not choose to put that money in.
    expect(recovery.isCustomerFundingType(type as string)).toBe(false);
  });
});


/**
 * ── The customer is told their card was paused ─────────────────────────────────
 *
 * A protective freeze made the card stop working and notified nobody. From the customer's
 * side that is indistinguishable from the card being broken: their subscription fails, the
 * merchant emails them about a payment problem, and PulsePay — which caused it deliberately
 * and for their benefit — said nothing.
 */
describe("the protective freeze notifies the customer", () => {
  beforeEach(() => {
    notifications.length = 0;
    notifiedKeys.clear();
    notifyShouldFail = false;
  });

  /** Drive a card to the freeze threshold, using the suite's own NSF fixture. */
  async function reachThreshold(tag = "notify") {
    let last: Awaited<ReturnType<typeof failures.recordCardFailure>> = null;
    for (let i = 0; i < 3; i++) {
      last = await failures.recordCardFailure(billableNsf(`${tag}_${i}`));
    }
    return last;
  }

  it("sends one notification when the freeze lands", async () => {
    const last = await reachThreshold("n_one");
    expect(last!.frozen).toBe(true);
    expect(notifications).toHaveLength(1);
  });

  it("names the remedy, not the mechanism", async () => {
    /*
     * "Top up your card" is actionable. "Protective freeze triggered by three billable
     * declines in a rolling 24-hour window" is not — the customer cannot act on a threshold,
     * and naming it invites a support ticket asking what it means.
     */
    await reachThreshold("n_remedy");
    const msg = notifications[0];
    expect(msg.body).toMatch(/top up/i);
    expect(msg.body).not.toMatch(/threshold|window|billab/i);
  });

  it("does not re-notify for further declines in the same window", async () => {
    /*
     * The card is already frozen after the third; a fourth and fifth decline have nothing new
     * to say, and telling someone twice that their card is paused reads as a second fault.
     */
    await reachThreshold("notify");
    await failures.recordCardFailure(billableNsf("notify_4"));
    expect(notifications).toHaveLength(1);
  });

  it("does not notify when the freeze did not happen", async () => {
    /*
     * Telling someone their card is paused when it is not is worse than silence — they would
     * top up to fix a problem that does not exist, and stop trusting the message that matters.
     */
    notifications.length = 0;
    transitionShouldFail = true;
    try {
      const last = await reachThreshold("n_nofreeze");
      expect(last!.frozen).toBe(false);
      expect(notifications).toHaveLength(0);
    } finally {
      transitionShouldFail = false;
    }
  });

  it("still freezes when the notification cannot be delivered", async () => {
    /*
     * The freeze is the protection; the message is the courtesy. A push that cannot be sent
     * must not make a successful freeze report as a failed one.
     */
    notifyShouldFail = true;
    const last = await reachThreshold("n_pushdown");
    expect(last!.frozen).toBe(true);
  });
});
