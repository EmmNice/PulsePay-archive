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
    DROP TABLE IF EXISTS email_outbox;
    DROP TABLE IF EXISTS card_failures;
    DROP TABLE IF EXISTS transactions;
    DROP TABLE IF EXISTS card_settings;
    DROP TABLE IF EXISTS virtual_cards;
    DROP TABLE IF EXISTS wallets;
    DROP TABLE IF EXISTS users;

    -- email and first_name are here because the freeze and decline-fee emails look the
    -- customer up. Without them the lookup throws, cards/emails.ts swallows it as designed,
    -- and every email assertion below would pass by never being reached.
    CREATE TABLE users (id varchar PRIMARY KEY, email varchar, first_name varchar,
postal_code                   varchar
);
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
      -- Mirrors migrate_fraud.ts. Read by feeRecovery's unfreeze notice, which keys the
      -- email on the freeze episode it is ending rather than on the card alone.
      frozen_at timestamp,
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
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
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

    -- The email queue. Present so the notices are asserted against real rows rather than
    -- against a mock of the thing under test.
    CREATE TABLE email_outbox (
      id serial PRIMARY KEY,
      dedupe_key text NOT NULL UNIQUE,
      user_id varchar,
      to_address text NOT NULL,
      subject text NOT NULL,
      html text NOT NULL,
      text_body text,
      from_address text,
      reply_to text,
      category varchar(48) NOT NULL,
      status varchar(16) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_error text,
      provider_message_id text,
      sent_at timestamp,
      claimed_at timestamp,
      -- Nullable, exactly as the model declares it. Campaign rows carry the email_sends row they
      -- deliver here; a card notification carries NULL. Omitting it made every queueEmail call in this
      -- suite fail its INSERT -- and because queueEmail logs and swallows by design, the symptom was
      -- seven assertions finding zero emails rather than an error naming the missing column.
      campaign_send_id integer,
      created_at timestamp NOT NULL DEFAULT now()
    );

    INSERT INTO users (id, email, first_name) VALUES ('${USER}', 'ada@example.com', 'Ada');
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
/** Queued email, oldest first. Asserted against the real table, not a spy. */
async function queuedEmails(category?: string): Promise<Record<string, unknown>[]> {
  return rows(
    `SELECT category, dedupe_key, subject, to_address, html FROM email_outbox ${
      category ? `WHERE category = '${category}'` : ""
    } ORDER BY id`,
  );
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
  /*
   * A configured FX rate is now a PRECONDITION for charging a dollar-priced fee in naira.
   *
   * The fee is priced in USD and debited in NGN, so it needs a rate. `getFxConfig` used to invent
   * one (₦1,650/$) when nothing was configured, which is why this fixture never had to say
   * anything — every case here was silently relying on that constant. It now refuses, so the rate
   * is stated explicitly, as production has it.
   *
   * The unconfigured case is asserted separately below, and it charges nothing.
   */
  /*
   * 1650 SPECIFICALLY, because that is what the deleted fallback produced.
   *
   * Every fee expectation in this file was written against `FALLBACK_NGN_PER_USD = 1650` without
   * saying so. Seeding the same number keeps each of those assertions meaning exactly what it
   * meant before, so this change is about the rate having to be CONFIGURED — not a silent rewrite
   * of the arithmetic a dozen tests are checking.
   */
  await client.exec(
    `INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1650'), ('fx_markup_rate', '0.015')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  transitions.length = 0;
  securityEvents.length = 0;
  /*
   * Cleared globally, not just in the two describes that used to do it locally.
   *
   * `resetDb` drops and recreates `card_failures`, so its serial restarts at 1 and failure
   * ids REPEAT across test cases — while `notifiedKeys` persisted for the whole file. A
   * dedupe key containing a failure id would therefore be seen as a duplicate of one from an
   * earlier test and silently dropped, which looks exactly like the notification not being
   * sent. Production ids are monotonic for the life of the table; this restores that
   * property per case instead of leaving a suite-wide artefact that can only mislead.
   */
  notifications.length = 0;
  notifiedKeys.clear();
  transitionShouldFail = false;
  /*
   * Reset globally, because it was a trap.
   *
   * One test sets `notifyShouldFail = true` to prove a freeze survives a broken push, and it
   * was only cleared by a `beforeEach` scoped to that test's own describe. Every case added
   * BELOW that block therefore ran with a push mock that throws — silently, because the
   * production call site swallows push failures by design. The symptom is a notification
   * assertion that fails for a reason nowhere near the code under test, which is exactly what
   * happened to the cases at the end of this file.
   */
  notifyShouldFail = false;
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

  it("does NOT charge, and does NOT throw, when no FX rate is configured", async () => {
    /*
     * ── HOW AN UNPRICEABLE FEE DEGRADES ──────────────────────────────────────
     *
     * The fee is priced in USD and debited in NGN, so with no configured rate there is no naira
     * figure to debit. Three behaviours were possible and only one is safe here:
     *
     *   · invent a rate — what the deleted `FALLBACK_NGN_PER_USD` did. It charged customers
     *     ₦1,650/$ for our own fee at a rate no operator had set.
     *   · throw — this runs inside a webhook handler. Throwing would fail the delivery and put a
     *     record of the customer's failed transaction at risk over a FEE.
     *   · charge nothing, record the failure, carry on. This one.
     *
     * It works because the rate resolves to `NaN` rather than 0: `!(NaN > 0)` short-circuits the
     * debit, so the money path is closed by arithmetic rather than by a branch someone has to
     * remember to write. A rate of 0 would have produced a ₦0.00 debit row instead — harmless
     * here, but a real amount elsewhere.
     */
    await client.exec(`DELETE FROM card_settings`);

    const result = await failures.recordCardFailure(billableNsf("ref_no_rate"));

    // The failure itself is still recorded — that is the customer's evidence.
    expect(result).not.toBeNull();
    expect(result!.billability).toBe("BILLABLE");
    // But nothing was taken, and nothing was left owing.
    expect(result!.feeChargedUsd).toBeNull();
    expect(await walletBalance()).toBe(50000);
    expect(await rows(`SELECT * FROM transactions WHERE type = 'card_failed_txn_fee'`)).toHaveLength(0);
    // And it is not silently parked as arrears either, which would bill it later at a rate
    // nobody had configured at the time it was incurred.
    const [failure] = await rows(`SELECT * FROM card_failures ORDER BY id DESC LIMIT 1`);
    expect(failure, "the failure itself must still be recorded").toBeDefined();
    expect(
      failure.outstanding_fee_ngn === null || Number(failure.outstanding_fee_ngn) === 0,
      `parked as arrears of ${failure.outstanding_fee_ngn} at a rate nobody configured`,
    ).toBe(true);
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
    /*
     * The failure is recorded against `swerv` (see `billableNsf`) and the confirmation arrives
     * naming a DIFFERENT provider. Provider event keys are only unique within a provider, so
     * two issuers can legitimately mint the same string — and promoting on the key alone would
     * charge a customer a fee for a failure that happened somewhere else.
     *
     * `psb` is used as the other provider because it is a real registered name; the point is
     * only that it is not the one that recorded the row.
     */
    await failures.recordCardFailure({
      ...billableNsf("shared_id"),
      providerReference: "shared_id",
      providerCharges: null,
    });
    const promoted = await failures.confirmFailureBillable({
      provider: "psb",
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
     * "Add funds to the card" is actionable. "Protective freeze triggered by three billable
     * declines in a rolling 24-hour window" is not — the customer cannot act on a threshold,
     * and naming it invites a support ticket asking what it means.
     *
     * The remedy is matched on "add funds", which replaced "top up" when this copy was raised
     * to the register the rest of the notifications use. The assertion is about there BEING a
     * remedy, so it tracks the wording rather than pinning a phrase for its own sake.
     */
    await reachThreshold("n_remedy");
    const msg = notifications[0];
    expect(msg.body).toMatch(/add funds/i);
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


// ── Email notices ────────────────────────────────────────────────────────────
//
// Asserted against real `email_outbox` rows rather than a mocked `queueEmail`, because the
// property that matters is the dedupe key — and a mock would happily accept two rows with
// the same key, which is exactly the bug the unique index exists to prevent.
//
// These emails were absent entirely before this suite grew these cases. A protective freeze
// notified by push only, which reaches nobody without the mobile app installed; and a
// decline fee — a debit with no transaction of the customer's own beside it, collected out
// of a later top-up when the wallet was short — was never announced at all.

describe("customer email notices", () => {
  it("emails the decline fee, naming the merchant and the amount charged", async () => {
    await failures.recordCardFailure(billableNsf("ref_email_1"));

    const [mail] = await queuedEmails("card_decline_fee");
    expect(mail, "a billable decline must tell the customer about the fee").toBeTruthy();
    expect(mail.to_address).toBe("ada@example.com");
    expect(String(mail.subject)).toContain("declined");
    expect(String(mail.html)).toContain("Google Inc");
    // The last four from `masked_number`, never the provider's card id — which is not a
    // card number and matches nothing on the customer's statement.
    expect(String(mail.html)).toContain("4242");
    expect(String(mail.html)).toContain("Ada");
  });

  it("keys the fee email on the provider's event key, so a redelivery cannot mail twice", async () => {
    await failures.recordCardFailure(billableNsf("ref_email_dupe"));
    await failures.recordCardFailure(billableNsf("ref_email_dupe"));

    expect(await queuedEmails("card_decline_fee")).toHaveLength(1);
    expect((await queuedEmails("card_decline_fee"))[0].dedupe_key).toBe(
      "card-decline-fee:ref_email_dupe",
    );
  });

  it("tells the customer the fee is owed, not taken, when the wallet cannot cover it", async () => {
    /*
     * The ambush this prevents. The fee becomes arrears that feeRecovery.ts collects from a
     * top-up days later, so without this wording a customer funds their wallet, finds money
     * missing, and has been told about neither the fee nor the debt.
     */
    await client.exec(`UPDATE wallets SET balance = '0.00' WHERE user_id = '${USER}'`);
    await failures.recordCardFailure(billableNsf("ref_email_nsf"));

    const [mail] = await queuedEmails("card_decline_fee");
    expect(mail).toBeTruthy();
    expect(String(mail.html)).toContain("outstanding");
    expect(String(mail.html)).toContain("next time you top up");
    // And must NOT claim it was taken, because it was not.
    expect(String(mail.subject)).not.toContain("charged to wallet");
  });

  it("emails the freeze alongside the push, keyed on the failure that caused it", async () => {
    await failures.recordCardFailure(billableNsf("ref_freeze_email"));

    const [mail] = await queuedEmails("card_frozen");
    expect(mail, "a protective freeze must reach customers without the app").toBeTruthy();
    expect(String(mail.subject)).toContain("paused");
    expect(String(mail.html)).toContain("4242");
    // Names the remedy, not the mechanism. A customer can act on "top up"; they can do
    // nothing with a rolling-window threshold.
    expect(String(mail.html)).toContain("top up");

    /*
     * Keyed on the card_failures row, and NOT on the decline streak.
     *
     * The streak was the original key and it was wrong, on both channels. A top-up resets
     * it to zero, so the decline that freezes the card a second time also has `streak === 1`
     * — the identical key, which the outbox's unique index then rejects, so the second
     * freeze is silent. The next case proves that; this one pins the shape.
     */
    expect(String(mail.dedupe_key)).toMatch(/^card-frozen:.+:failure-\d+$/);
    expect(String(mail.dedupe_key)).not.toContain("streak");

    // Both channels fire for one freeze, and both key on the same episode.
    const push = notifications.filter((n) => n.dedupeKey.startsWith("card-protection-freeze:"));
    expect(push).toHaveLength(1);
    expect(push[0].dedupeKey).toContain("failure-");
  });

  it("says the money is safe, because a frozen card reads as a frozen account", async () => {
    await failures.recordCardFailure(billableNsf("ref_freeze_safe"));
    const [mail] = await queuedEmails("card_frozen");
    expect(String(mail.html)).toContain("Your money is safe");
  });

  it("does not email the freeze again while the card stays frozen", async () => {
    /*
     * A merchant retrying against an empty card re-enters this path with the card already
     * frozen. Four emails about one fault reads as four faults — the mistake the push
     * implementation made before the episode key was introduced.
     */
    await failures.recordCardFailure(billableNsf("ref_retry_1"));
    await failures.recordCardFailure(billableNsf("ref_retry_2"));
    await failures.recordCardFailure(billableNsf("ref_retry_3"));

    expect(await queuedEmails("card_frozen")).toHaveLength(1);
    // The fee, however, is charged and announced every time — each retry costs real money.
    expect((await queuedEmails("card_decline_fee")).length).toBe(3);
  });

  it("notifies a genuinely new freeze after the customer tops up", async () => {
    /*
     * The regression this suite found in shipped code.
     *
     * A top-up resets the streak, so the decline that freezes the card the second time
     * carries `streak === 1` exactly as the first one did. Keyed on the streak, both
     * episodes produce `…:streak-1`, the unique index rejects the second, and a customer
     * whose card was frozen, funded, and frozen again is told once — about the first one.
     *
     * Both channels are asserted, because both had the bug.
     */
    await failures.recordCardFailure(billableNsf("ref_episode_a"));
    await failures.resetConsecutiveDeclines(CARD);
    await client.exec(
      `UPDATE virtual_cards SET status = 'active', freeze_reason = NULL WHERE card_id = '${CARD}'`,
    );
    await failures.recordCardFailure(billableNsf("ref_episode_b"));

    expect(await queuedEmails("card_frozen")).toHaveLength(2);
    expect(
      notifications.filter((n) => n.dedupeKey.startsWith("card-protection-freeze:")),
    ).toHaveLength(2);
  });

  it("sends no email for a failure that costs the customer nothing", async () => {
    /*
     * A timeout is our problem, not theirs. Emailing about it would charge a customer's
     * attention for an outage they did not cause and cannot act on.
     */
    await failures.recordCardFailure({
      cardId: CARD,
      provider: "swerv",
      providerEventKey: "ref_timeout",
      providerReason: "Request timed out",
      amount: 5,
      currency: "USD",
      merchantName: "Netflix",
      providerCharges: 0,
    });

    expect(await queuedEmails("card_decline_fee")).toHaveLength(0);
    expect(await queuedEmails("card_frozen")).toHaveLength(0);
  });

  it("never puts a full card number in an email", async () => {
    /*
     * An email is a plaintext copy on a mail server we do not control. Full details are
     * revealed in-app behind a PIN step-up, and no template here may carry them.
     */
    await failures.recordCardFailure(billableNsf("ref_pan"));
    for (const mail of await queuedEmails()) {
      const html = String(mail.html);
      expect(html).not.toMatch(/\b\d{13,19}\b/);
      // Nor the provider's card identifier, which is not a card number and helps nobody.
      expect(html).not.toContain(CARD);
    }
  });

  it("does not let a broken mailer stop the fee or the freeze", async () => {
    /*
     * The contract every call site here depends on. These emails sit inside the freeze path,
     * and a mailer that can abort a freeze is a far worse defect than a missing email.
     */
    await client.exec(`DROP TABLE email_outbox`);

    const result = await failures.recordCardFailure(billableNsf("ref_no_outbox"));
    expect(result!.feeChargedUsd).toBe(1);
    expect(await walletBalance()).toBe(50000 - FEE_NGN);
    const [card] = await rows(`SELECT status FROM virtual_cards WHERE card_id = '${CARD}'`);
    expect(card.status).toBe("frozen");
  });
});
