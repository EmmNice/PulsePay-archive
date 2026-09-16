/**
 * The crash window between the 200 ack and the credit, and the replayer that closes it.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug this file was written against
 *
 * `handleInboundWebhook` acks 9PSB with a 200 and then does the money work in a
 * `setImmediate`. Every failure it can SEE was already recoverable: `markLog("failed")`
 * releases the `(provider, event_ref)` mutex, 9PSB retries, and `reclaimAbandonedMutex`
 * lets the retry through.
 *
 * The process DYING was not. A redeploy or an OOM kill in that window left:
 *
 *   • `webhook_logs`  — `pending`, ref still locked
 *   • `webhook_queue` — `processing`, and nothing on earth read it
 *   • 9PSB            — holding a 200, so no redelivery would ever come
 *
 * `routes.ts` stated the consequence itself: "nothing in this codebase consumes
 * webhook_queue. The table is write-only." A real settlement in that state had left the
 * sender's account and would never reach the customer.
 *
 * ## Why these tests build the crash state directly
 *
 * A crash cannot be provoked from inside the process under test without also killing the
 * test. What CAN be asserted is the contract: given exactly the rows a crash leaves
 * behind — written here with the real `encodeQueuePayload`, not a hand-rolled shape —
 * the replayer settles the money exactly once, and only on the provider's authority.
 *
 * The two properties worth more than the rest:
 *
 *   1. Replay NEVER credits a stored amount. It re-calls `confirm()` every time, and the
 *      test proves it by storing ₦999,999 and confirming ₦500.
 *   2. Replay is idempotent. Running it twice over a row that was already credited must
 *      leave one credit, because in production we cannot know how far the dead attempt got.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
/*
 * A real 32-byte key, so the encrypted section of the payload is genuinely exercised rather
 * than falling through to the development fallback.
 *
 * `??=`, not `=`, and that matters. Assigning unconditionally clobbers the key for any file
 * that shares the worker, and `date-of-birth-encryption.test.ts` — which sets its own with
 * `??=` — then encrypts and decrypts across a key change and fails. It passed in isolation
 * and failed in the full run, which is the signature of exactly this. These tests need only
 * SOME valid key, never a specific one, so deferring to whatever is already set is free.
 */
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../../fees", () => ({ computeInboundFee: async () => 0 }));
vi.mock("../../notifications", () => ({
  createNotification: async () => undefined,
  notifyUser: async () => undefined,
}));
vi.mock("../../notifications/notifyUser", () => ({ notifyUser: async () => undefined }));

import type {
  InboundWebhookProvider,
  NormalizedInboundEvent,
  InboundConfirmation,
} from "../InboundWebhookProvider";

/**
 * A stub provider whose confirmation is controllable, so a test can say "the provider is
 * unreachable now" or "the provider settles ₦500, whatever the webhook claimed".
 */
const confirmImpl = vi.fn<(evt: NormalizedInboundEvent) => Promise<InboundConfirmation>>();

const stubProvider: InboundWebhookProvider = {
  name: "psb",
  enabled: true,
  authenticate: () => true,
  parse: (ctx) => ctx.body as any as NormalizedInboundEvent,
  confirm: (evt) => confirmImpl(evt),
  ack: () => ({ status: true }),
};

// The replayer resolves providers through the registry; point it at the stub.
vi.mock("../registry", () => ({
  getInboundWebhookProvider: (name: string) => (name === "psb" ? stubProvider : undefined),
  listInboundWebhookProviders: () => [stubProvider],
  activeBankCreditProvider: () => "psb",
  logInboundWebhookStatus: () => undefined,
}));

const { replayInboundWebhookQueue, REPLAY_ATTEMPT_BUDGET, countUnrecoveredWebhooks } = await import(
  "../webhookQueueReplayer.js"
);
const { encodeQueuePayload, decodeQueuePayload, revealSensitiveSection, meterTokenFingerprint } =
  await import("../webhookQueuePayload.js");
const { countStalledWebhooks } = await import("../webhookQueueReplayer.js");
const { creditQuarantineCommands } = await import("../../migrate_credit_quarantine.js");
const { creditNoteTag } = await import("../../idempotency.js");

const OWNER = "user-owner";
const OWNED_NUMBER = "1100072516";

function bankCreditEvent(over: Partial<NormalizedInboundEvent> = {}): NormalizedInboundEvent {
  return {
    kind: "bank_credit",
    providerRef: "nip-0001",
    accountNumber: OWNED_NUMBER,
    amount: "500.00",
    senderName: "MUSA BELLO",
    senderAccountNumber: "0123456789",
    senderBank: "OPAY",
    narration: "rent",
    raw: {},
    ...over,
  };
}

/**
 * Write exactly the rows a crash between the ack and the credit leaves behind.
 *
 * `agedMinutes` backdates the queue row so it is past the orphan window — the replayer
 * deliberately will not touch a `processing` row that might still be live work.
 */
async function seedCrashedDelivery(
  evt: NormalizedInboundEvent,
  opts: { agedMinutes?: number; status?: string; attempts?: number; payload?: string } = {},
) {
  const { agedMinutes = 30, status = "processing", attempts = 0 } = opts;
  const payload = opts.payload ?? encodeQueuePayload(evt);
  await client.query(
    `INSERT INTO webhook_logs (provider, event_ref, event_type, status) VALUES ($1, $2, $3, 'pending')`,
    ["psb", evt.providerRef, evt.kind],
  );
  const r = await client.query<{ id: number }>(
    `INSERT INTO webhook_queue (provider, payload, headers, status, attempts, created_at, processed_at)
     VALUES ($1, $2, '{"auth":"[redacted]"}', $3, $4, now() - ($5 || ' minutes')::interval, NULL)
     RETURNING id`,
    ["psb", payload, status, attempts, String(agedMinutes)],
  );
  return r.rows[0]!.id;
}

async function balanceOf(userId: string): Promise<string> {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE user_id = $1`, [
    userId,
  ]);
  return r.rows[0]?.balance ?? "missing";
}

async function creditRows(ref: string) {
  const tag = creditNoteTag({ kind: "bank_credit", provider: "psb", reference: ref });
  const r = await client.query<{ id: number; amount: string }>(
    `SELECT id, amount FROM transactions WHERE note = $1`,
    [tag],
  );
  return r.rows;
}

async function queueRow(id: number) {
  const r = await client.query<{ status: string; attempts: number; last_error: string | null }>(
    `SELECT status, attempts, last_error FROM webhook_queue WHERE id = $1`,
    [id],
  );
  return r.rows[0]!;
}

async function securityEvents(type: string) {
  const r = await client.query<{ severity: string; details: string }>(
    `SELECT severity, details FROM security_events WHERE type = $1`,
    [type],
  );
  return r.rows;
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email text, first_name text, last_name text,
      kyc_tier integer DEFAULT 2,
      effective_tier text,
      account_type text DEFAULT 'individual',
      premium_vip_daily_ngn numeric(14,2),
      premium_vip_per_txn_ngn numeric(14,2),
      premium_vip_balance_uncapped boolean NOT NULL DEFAULT false,
      onboarding_step text DEFAULT 'COMPLETE',
      pnd_restricted_at timestamp,
      postal_code varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL, direction text,
      status text NOT NULL DEFAULT 'completed',
      note text, created_at timestamp DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text,
      meter_token text, meter_token_at timestamp
    );
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY, user_id varchar NOT NULL,
      account_reference text NOT NULL UNIQUE,
      account_name text NOT NULL, account_number text NOT NULL,
      bank_name text NOT NULL, bank_code text, all_accounts text,
      contract_code text, currency_code text DEFAULT 'NGN',
      provider text NOT NULL DEFAULT 'legacy',
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      is_active boolean DEFAULT true, created_at timestamp DEFAULT now()
    );
    CREATE TABLE webhook_logs (
      id serial PRIMARY KEY, provider text NOT NULL, event_ref text NOT NULL,
      event_type text, status text NOT NULL DEFAULT 'processed',
      processed_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX webhook_logs_provider_event_ref_idx ON webhook_logs (provider, event_ref);
    CREATE TABLE webhook_queue (
      id serial PRIMARY KEY, provider text NOT NULL, payload text NOT NULL,
      headers text, status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0, last_error text,
      processed_at timestamp, created_at timestamp DEFAULT now()
    );
    CREATE TABLE security_events (
      id serial PRIMARY KEY, type text NOT NULL, severity text NOT NULL,
      user_id varchar, ip_address text, details text, endpoint text,
      acknowledged_at timestamp, acknowledged_by varchar, acknowledged_note text,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY, source text NOT NULL, amount numeric(14,2) NOT NULL,
      reference text, description text, created_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX uniq_transactions_credit_marker
      ON transactions (note) WHERE note LIKE '%\\_ref:%';
  `);
  for (const sql of creditQuarantineCommands()) await client.exec(sql);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  confirmImpl.mockReset();
  confirmImpl.mockResolvedValue({ confirmed: true, amount: "500.00" });
  await client.exec(`
    DELETE FROM inbound_credit_quarantine;
    DELETE FROM transactions;
    DELETE FROM webhook_logs;
    DELETE FROM webhook_queue;
    DELETE FROM security_events;
    DELETE FROM virtual_accounts;
    DELETE FROM wallets;
    DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, kyc_tier)
      VALUES ('${OWNER}', 'owner@example.com', 'Ada', 'Obi', 2);
    INSERT INTO wallets (user_id, balance) VALUES ('${OWNER}', '1000.00');
    INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider)
      VALUES ('${OWNER}', 'REF-OWNER', 'PP / ADA OBI', '${OWNED_NUMBER}', '9PSB', 'psb');
  `);
});

describe("the crash window is recoverable", () => {
  it("replays an orphaned delivery and credits the wallet exactly once", async () => {
    const evt = bankCreditEvent();
    const qid = await seedCrashedDelivery(evt);

    expect(await balanceOf(OWNER)).toBe("1000.00");

    const swept = await replayInboundWebhookQueue();

    expect(swept.replayed).toBe(1);
    expect(await balanceOf(OWNER)).toBe("1500.00");
    expect(await creditRows(evt.providerRef)).toHaveLength(1);
    expect((await queueRow(qid)).status).toBe("done");
  });

  it("settles the abandoned mutex row rather than leaving the ref locked for ever", async () => {
    const evt = bankCreditEvent();
    await seedCrashedDelivery(evt);
    await replayInboundWebhookQueue();

    const r = await client.query<{ status: string }>(
      `SELECT status FROM webhook_logs WHERE provider = 'psb' AND event_ref = $1`,
      [evt.providerRef],
    );
    expect(r.rows[0]?.status).toBe("processed");
  });

  it("does NOT touch a processing row that could still be live work", async () => {
    const evt = bankCreditEvent();
    // Two minutes old — well inside the ten-minute orphan window.
    const qid = await seedCrashedDelivery(evt, { agedMinutes: 2 });

    const swept = await replayInboundWebhookQueue();

    expect(swept.examined).toBe(0);
    expect(await balanceOf(OWNER)).toBe("1000.00");
    expect((await queueRow(qid)).status).toBe("processing");
    expect(confirmImpl).not.toHaveBeenCalled();
  });

  it("is idempotent — a second sweep over an already-credited reference adds nothing", async () => {
    const evt = bankCreditEvent();
    await seedCrashedDelivery(evt);

    await replayInboundWebhookQueue();
    expect(await balanceOf(OWNER)).toBe("1500.00");

    // Force the row back into a replayable state, as a stuck row would be, and prove the
    // credit guards — not the queue status — are what stop the second credit.
    await client.exec(`UPDATE webhook_queue SET status = 'failed', attempts = 0`);
    await replayInboundWebhookQueue();

    expect(await balanceOf(OWNER)).toBe("1500.00");
    expect(await creditRows(evt.providerRef)).toHaveLength(1);
  });
});

describe("replay is provider-authoritative", () => {
  it("credits the provider's confirmed amount, never the amount stored in the row", async () => {
    // The stored row claims ₦999,999. The provider settles ₦500.
    const evt = bankCreditEvent({ amount: "999999.00" });
    await seedCrashedDelivery(evt);
    confirmImpl.mockResolvedValue({ confirmed: true, amount: "500.00" });

    await replayInboundWebhookQueue();

    expect(await balanceOf(OWNER)).toBe("1500.00");
    const rows = await creditRows(evt.providerRef);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.amount)).toBe(500);
  });

  it("re-confirms with the provider on every single replay", async () => {
    const evt = bankCreditEvent();
    await seedCrashedDelivery(evt);

    await replayInboundWebhookQueue();

    expect(confirmImpl).toHaveBeenCalledTimes(1);
    expect(confirmImpl.mock.calls[0]![0]!.providerRef).toBe(evt.providerRef);
  });

  it("credits nothing when the provider no longer confirms the event", async () => {
    const evt = bankCreditEvent();
    const qid = await seedCrashedDelivery(evt);
    confirmImpl.mockResolvedValue({ confirmed: false, message: "not found" });

    await replayInboundWebhookQueue();

    expect(await balanceOf(OWNER)).toBe("1000.00");
    expect(await creditRows(evt.providerRef)).toHaveLength(0);
    expect((await queueRow(qid)).status).toBe("done");
  });

  it("credits nothing when the provider is unreachable, and leaves the row retryable", async () => {
    const evt = bankCreditEvent();
    const qid = await seedCrashedDelivery(evt);
    confirmImpl.mockRejectedValue(new Error("ETIMEDOUT"));

    await replayInboundWebhookQueue();

    expect(await balanceOf(OWNER)).toBe("1000.00");
    const row = await queueRow(qid);
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(1);
  });

  it("refuses to credit a confirmation that carries no amount", async () => {
    const evt = bankCreditEvent();
    await seedCrashedDelivery(evt);
    confirmImpl.mockResolvedValue({ confirmed: true });

    await replayInboundWebhookQueue();

    expect(await balanceOf(OWNER)).toBe("1000.00");
    expect(await creditRows(evt.providerRef)).toHaveLength(0);
  });
});

describe("the attempt budget", () => {
  it("matches 9PSB's own documented retry budget", () => {
    expect(REPLAY_ATTEMPT_BUDGET).toBe(10);
  });

  it("stops picking up a row once the budget is spent", async () => {
    const evt = bankCreditEvent();
    const qid = await seedCrashedDelivery(evt, {
      status: "failed",
      attempts: REPLAY_ATTEMPT_BUDGET,
    });

    const swept = await replayInboundWebhookQueue();

    expect(swept.examined).toBe(0);
    expect(confirmImpl).not.toHaveBeenCalled();
    expect((await queueRow(qid)).attempts).toBe(REPLAY_ATTEMPT_BUDGET);
  });

  it("does not even SELECT a recently-failed row, so it cannot consume a slot", async () => {
    const evt = bankCreditEvent();
    await seedCrashedDelivery(evt, { status: "failed", attempts: 3, agedMinutes: 0 });
    await client.exec(`UPDATE webhook_queue SET processed_at = now()`);

    const swept = await replayInboundWebhookQueue();

    /*
     * `examined: 0`, not `skipped: 1`. The backoff is enforced in SQL now, so a deferred
     * row is never a candidate — which is the whole point. When it was filtered in
     * JavaScript after `ORDER BY id LIMIT 25`, a deferred row still occupied one of the 25
     * slots, and 25 low-id rows in backoff could starve every newer row (including crash
     * orphans holding real money) for hours.
     */
    expect(swept.examined).toBe(0);
    expect(swept.skipped).toBe(0);
    expect(confirmImpl).not.toHaveBeenCalled();
  });

  it("does not let a backlog of deferred rows starve a crash orphan", async () => {
    /*
     * The starvation scenario, made concrete: MAX_PER_SWEEP is 25, so seed 30 deferred
     * `failed` rows with LOW ids and then one orphan with a HIGH id. Under the old
     * post-selection filter the 25 lowest ids were selected, all discarded as deferred, and
     * the orphan — the only row holding money the provider will never redeliver — was never
     * reached.
     */
    for (let i = 0; i < 30; i += 1) {
      await client.query(
        `INSERT INTO webhook_queue (provider, payload, status, attempts, created_at, processed_at)
         VALUES ('psb', $1, 'failed', 3, now(), now())`,
        [encodeQueuePayload(bankCreditEvent({ providerRef: `deferred-${i}` }))],
      );
    }
    const evt = bankCreditEvent({ providerRef: "orphan-holding-money" });
    const orphanId = await seedCrashedDelivery(evt);

    const swept = await replayInboundWebhookQueue();

    expect(swept.replayed).toBe(1);
    expect((await queueRow(orphanId)).status).toBe("done");
    expect(await balanceOf(OWNER)).toBe("1500.00");
  });

  it("prioritises orphans over retries when both are eligible", async () => {
    // An orphan holds a 200 the provider will never retry; a `failed` row still has
    // 9PSB's own retry schedule behind it. Orphans are selected first for that reason.
    for (let i = 0; i < 30; i += 1) {
      await client.query(
        `INSERT INTO webhook_queue (provider, payload, status, attempts, created_at, processed_at)
         VALUES ('psb', $1, 'failed', 1, now() - interval '10 days', now() - interval '10 days')`,
        [encodeQueuePayload(bankCreditEvent({ providerRef: `eligible-retry-${i}` }))],
      );
    }
    const orphanId = await seedCrashedDelivery(bankCreditEvent({ providerRef: "the-orphan" }));

    await replayInboundWebhookQueue();

    // The orphan was reached despite 30 eligible lower-id retries ahead of it.
    expect((await queueRow(orphanId)).status).toBe("done");
  });

  it("reports a row stuck mid-processing, which no report covered before", async () => {
    /*
     * The sweep this replayer replaced flipped stale `processing` rows to `failed`, which at
     * least made them visible to the admin diag. Replacing it with real replay closed the
     * recovery gap and would have opened a visibility one: neither the exhaustion count nor
     * the diag endpoint matches a `processing` row.
     */
    await seedCrashedDelivery(bankCreditEvent(), { agedMinutes: 120 });
    expect(await countStalledWebhooks()).toBe(1);
    // A fresh row is not reported, because it may legitimately still be in flight.
    await client.exec(`UPDATE webhook_queue SET processed_at = now()`);
    expect(await countStalledWebhooks()).toBe(0);
  });

  it("re-examines a claim that died mid-replay, rather than stranding it", async () => {
    /*
     * A replay that dies leaves the row in `replaying`. If the orphan query did not include
     * that status the row would be stranded by its own claim — the new status would have
     * created the very problem it was added to prevent.
     */
    const evt = bankCreditEvent();
    const qid = await seedCrashedDelivery(evt, { status: "replaying", agedMinutes: 30 });

    const swept = await replayInboundWebhookQueue();

    expect(swept.replayed).toBe(1);
    expect((await queueRow(qid)).status).toBe("done");
  });

  it("does not touch a FRESH claim, so a live replay is not yanked out from under itself", async () => {
    const evt = bankCreditEvent();
    const qid = await seedCrashedDelivery(evt, { status: "replaying", agedMinutes: 2 });

    const swept = await replayInboundWebhookQueue();

    expect(swept.examined).toBe(0);
    expect((await queueRow(qid)).status).toBe("replaying");
    expect(confirmImpl).not.toHaveBeenCalled();
  });

  it("raises ONE critical alert for manual review when replay is exhausted", async () => {
    const evt = bankCreditEvent();
    const qid = await seedCrashedDelivery(evt, {
      status: "failed",
      attempts: REPLAY_ATTEMPT_BUDGET - 1,
      agedMinutes: 600,
    });
    confirmImpl.mockRejectedValue(new Error("ETIMEDOUT"));

    const swept = await replayInboundWebhookQueue();
    expect(swept.exhausted).toBe(1);

    const alerts = await securityEvents("webhook_replay_exhausted");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe("critical");
    // The alert must warn that the webhook-claimed figure is not authority to credit.
    expect(alerts[0]!.details).toContain("UNVERIFIED");

    expect((await queueRow(qid)).attempts).toBeGreaterThanOrEqual(REPLAY_ATTEMPT_BUDGET);
    expect(await countUnrecoveredWebhooks()).toBe(1);

    // A later sweep must not alert again.
    await replayInboundWebhookQueue();
    expect(await securityEvents("webhook_replay_exhausted")).toHaveLength(1);
  });

  it("never credits money as a side effect of exhausting the budget", async () => {
    const evt = bankCreditEvent();
    await seedCrashedDelivery(evt, {
      status: "failed",
      attempts: REPLAY_ATTEMPT_BUDGET - 1,
      agedMinutes: 600,
    });
    confirmImpl.mockRejectedValue(new Error("ETIMEDOUT"));

    await replayInboundWebhookQueue();

    expect(await balanceOf(OWNER)).toBe("1000.00");
    expect(await creditRows(evt.providerRef)).toHaveLength(0);
  });
});

describe("the stored payload protects what it carries", () => {
  it("keeps no plaintext sender identity or meter token in the row", () => {
    const payload = encodeQueuePayload(
      bankCreditEvent({ kind: "meter_token", meterToken: "0123 4567 8901 2345 6789" }),
    );

    expect(payload).not.toContain("0123 4567 8901 2345 6789");
    expect(payload).not.toContain("MUSA BELLO");
    expect(payload).not.toContain("0123456789");
    expect(payload).not.toContain("OPAY");
  });

  it("still carries the fields replay needs in the clear", () => {
    const decoded = decodeQueuePayload(encodeQueuePayload(bankCreditEvent()))!;

    expect(decoded.ref).toBe("nip-0001");
    expect(decoded.kind).toBe("bank_credit");
    expect(decoded.accountNumber).toBe(OWNED_NUMBER);
    expect(decoded.hasSensitive).toBe(true);
  });

  it("round-trips the sensitive section only through an explicit decrypt", () => {
    const payload = encodeQueuePayload(
      bankCreditEvent({ meterToken: "0123 4567 8901 2345 6789" }),
    );

    const revealed = revealSensitiveSection(payload);
    expect(revealed.senderName).toBe("MUSA BELLO");
    expect(revealed.meterToken).toBe("0123 4567 8901 2345 6789");
  });

  it("fingerprints a token without making it recoverable", () => {
    const token = "0123 4567 8901 2345 6789";
    const fp = meterTokenFingerprint(token);

    expect(fp).not.toContain(token);
    expect(fp).toContain("/24c");
    // Same token, same fingerprint — that is what makes two log lines correlatable.
    expect(meterTokenFingerprint(token)).toBe(fp);
    expect(meterTokenFingerprint("different token here")).not.toBe(fp);
  });

  it("parks a pre-encryption meter_token row instead of replaying an empty token", async () => {
    // A v1 row, as written before the payload had an encrypted section.
    const legacy = JSON.stringify({
      ref: "metertoken:9PE000000000008001",
      kind: "meter_token",
      amount: null,
      accountNumber: null,
    });
    const qid = await seedCrashedDelivery(
      bankCreditEvent({ kind: "meter_token", providerRef: "metertoken:9PE000000000008001" }),
      { payload: legacy },
    );

    const swept = await replayInboundWebhookQueue();

    expect(swept.exhausted).toBe(1);
    const row = await queueRow(qid);
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("token was never persisted");

    const alerts = await securityEvents("webhook_replay_exhausted");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.details).toContain("has paid and has no token");
  });

  it("parks an undecodable row rather than looping on it", async () => {
    const qid = await seedCrashedDelivery(bankCreditEvent(), { payload: "not json at all" });

    const swept = await replayInboundWebhookQueue();

    expect(swept.exhausted).toBe(1);
    expect((await queueRow(qid)).last_error).toContain("could not be decoded");
  });

  it("does not leak the sensitive section into the exhaustion alert", async () => {
    await seedCrashedDelivery(bankCreditEvent(), {
      status: "failed",
      attempts: REPLAY_ATTEMPT_BUDGET - 1,
      agedMinutes: 600,
    });
    confirmImpl.mockRejectedValue(new Error("ETIMEDOUT"));

    await replayInboundWebhookQueue();

    const alerts = await securityEvents("webhook_replay_exhausted");
    expect(alerts[0]!.details).not.toContain("MUSA BELLO");
    expect(alerts[0]!.details).not.toContain("OPAY");
  });
});
