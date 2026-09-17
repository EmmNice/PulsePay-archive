/**
 * Money that arrives and cannot be attributed is HELD, and money that arrives twice is
 * credited once.
 *
 * ## What was wrong
 *
 * Three separate holes in the one pipeline that turns a provider notification into a
 * wallet credit, all of them in the failure paths rather than the happy path — which is
 * why they survived:
 *
 *  1. **Unattributable credits were dropped.** When a destination NUBAN matched no active
 *     account, or matched several, the handler marked its webhook row `failed` with the
 *     reason "unattributable" and returned. The amount had been confirmed by the provider,
 *     so the money had genuinely left the sender's account — and then existed nowhere on
 *     this platform. No list, no alert, nothing to answer "where is my deposit?" with.
 *
 *  2. **A broken database read as "already processed".** The `catch` around the
 *     idempotency mutex insert had no condition. A connection drop was indistinguishable
 *     from a duplicate reference, so the event was acked, the provider stopped retrying,
 *     and the deposit was lost — or worse, processing continued with no mutex held.
 *
 *  3. **A credited deposit could retry for ever.** Losing the race to the credit-marker
 *     unique index threw, which was recorded as a generic exception, which RELEASES the
 *     mutex reference so the provider retries. It then raced and lost again. An unbounded
 *     loop over money that had been correctly credited all along.
 *
 * ## Why these drive the real handler
 *
 * All three are properties of `handleInboundWebhook`'s control flow — which branch runs,
 * in what order, and what it leaves behind in the database. Asserting on source text
 * would prove the code was written, not that it works. So these run the actual handler,
 * with a stub provider, against a real PostgreSQL (PGlite), and then inspect the rows.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

// Fees are an admin-configurable lookup that would need its own tables; inbound fee is 0
// by default in production anyway, so it is stubbed to keep this test about attribution.
vi.mock("../fees", () => ({ computeInboundFee: async () => 0 }));
// Notifications reach out to email/push. Not what is under test.
vi.mock("../notifications", () => ({
  createNotification: async () => undefined,
  notifyUser: async () => undefined,
}));

const { handleInboundWebhook } = await import("../webhooks/handleInboundWebhook.js");
const { creditQuarantineCommands } = await import("../migrate_credit_quarantine.js");
const { creditNoteTag } = await import("../idempotency.js");
const { storage } = await import("../storage");
import type {
  InboundWebhookProvider,
  NormalizedInboundEvent,
} from "../webhooks/InboundWebhookProvider";

const OWNER = "user-owner";
const OTHER = "user-other";
/** A NUBAN legitimately held by one customer. */
const OWNED_NUMBER = "1100072516";
/** The shared collection account from the incident: two active rows, no single owner. */
const CONTESTED_NUMBER = "9098115792";
/** A number this platform has never issued. */
const UNKNOWN_NUMBER = "0000000000";

/**
 * A minimal provider that always authenticates and always confirms.
 *
 * Deliberately permissive: the checks under test are the ones AFTER authentication and
 * confirmation, and a stub that could fail those would mask them.
 */
function stubProvider(evt: Partial<NormalizedInboundEvent> & { providerRef: string }): {
  provider: InboundWebhookProvider;
  confirmAmount: { value: string | undefined };
} {
  const confirmAmount = { value: evt.amount ?? "5000" };
  const provider: InboundWebhookProvider = {
    name: "psb",
    enabled: true,
    authenticate: () => true,
    parse: () => ({
      kind: "bank_credit",
      currency: "NGN",
      raw: {},
      ...evt,
    }) as NormalizedInboundEvent,
    confirm: async () => ({ confirmed: true, amount: confirmAmount.value }),
    ack: () => ({ status: true }),
  };
  return { provider, confirmAmount };
}

/** Express request/response doubles, plus a promise that settles when the ack is sent. */
function fakeExchange() {
  let resolveAck: () => void;
  const acked = new Promise<void>((r) => {
    resolveAck = r;
  });
  const res: any = {
    statusCode: 0,
    body: undefined as any,
    headersSent: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      this.headersSent = true;
      resolveAck();
      return this;
    },
  };
  const req: any = { headers: {}, body: {}, query: {}, socket: { remoteAddress: "127.0.0.1" } };
  return { req, res, acked };
}

/**
 * Run the handler and wait for the ASYNC block to finish.
 *
 * The handler acks first and credits in a `setImmediate`, which is what makes it survive
 * 9PSB's aggressive retry timeouts. Tests therefore have to wait past the ack, not for it
 * — asserting straight after `handleInboundWebhook` resolves would inspect the database
 * before any of the work under test had run.
 */
async function deliver(provider: InboundWebhookProvider) {
  const { req, res, acked } = fakeExchange();
  await handleInboundWebhook(provider, req, res);
  await acked.catch(() => {});
  // Two macrotask turns: one to let setImmediate fire, one for the awaits inside it.
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  return res;
}

async function balanceOf(userId: string): Promise<string> {
  const r = await client.query<{ balance: string }>(
    `SELECT balance FROM wallets WHERE user_id = $1`,
    [userId],
  );
  return r.rows[0]?.balance ?? "missing";
}

beforeAll(async () => {
  /*
   * Hand-written DDL, matching the model, because the schema package's migrations need a
   * live pool. Only the tables this pipeline touches.
   */
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      kyc_tier integer DEFAULT 2,
      effective_tier text,
      account_type text DEFAULT 'individual',
      -- The Premium VIP (Ultimate) grant. The inbound-credit path resolves the balance cap via
      -- balanceCapForWallet, which selects these, so their absence fails the query rather than the
      -- behaviour under test. Mirrors lib/db users + migrate_limit_upgrade.ts.
      premium_vip_daily_ngn numeric(14,2),
      premium_vip_per_txn_ngn numeric(14,2),
      premium_vip_balance_uncapped boolean NOT NULL DEFAULT false,
      onboarding_step text DEFAULT 'COMPLETE',
      -- Post No Debit. Mirrors migrate_pnd.ts. Present because the inbound credit path now
      -- reads it to decide whether to bank the money or hold it in escrow, so its absence
      -- fails the query rather than the behaviour under test.
      pnd_restricted_at timestamp,
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      currency text NOT NULL DEFAULT 'NGN'
    );
    -- Matches the model. wallet_transaction_reference is a defaultRandom() uuid in
    -- Drizzle, so a default is needed here too. pgcrypto is unavailable in PGlite, but
    -- gen_random_uuid() is built in from PG13 onwards, which is what this runs.
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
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
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      account_reference text NOT NULL UNIQUE,
      account_name text NOT NULL,
      account_number text NOT NULL,
      bank_name text NOT NULL,
      bank_code text,
      all_accounts text,
      contract_code text,
      currency_code text DEFAULT 'NGN',
      provider text NOT NULL DEFAULT 'legacy',
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      is_active boolean DEFAULT true,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE webhook_logs (
      id serial PRIMARY KEY,
      provider text NOT NULL,
      event_ref text NOT NULL,
      event_type text,
      status text NOT NULL DEFAULT 'processed',
      processed_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX webhook_logs_provider_event_ref_idx ON webhook_logs (provider, event_ref);
    CREATE TABLE webhook_queue (
      id serial PRIMARY KEY,
      provider text NOT NULL,
      payload text NOT NULL,
      headers text,
      status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      last_error text,
      processed_at timestamp,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE security_events (
      id serial PRIMARY KEY,
      type text NOT NULL,
      severity text NOT NULL,
      user_id varchar,
      ip_address text,
      details text,
      endpoint text,
      acknowledged_at timestamp,
      acknowledged_by varchar,
      acknowledged_note text,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY,
      source text NOT NULL,
      amount numeric(14,2) NOT NULL,
      reference text,
      description text,
      created_at timestamp DEFAULT now()
    );
    -- The real guard against a double credit, from migrate_wallet_integrity.ts.
    CREATE UNIQUE INDEX uniq_transactions_credit_marker
      ON transactions (note) WHERE note LIKE '%\\_ref:%';
  `);
  for (const sql of creditQuarantineCommands()) {
    await client.exec(sql);
  }
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM inbound_credit_quarantine;
    DELETE FROM transactions;
    DELETE FROM webhook_logs;
    DELETE FROM webhook_queue;
    DELETE FROM security_events;
    DELETE FROM virtual_accounts;
    DELETE FROM wallets;
    DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, kyc_tier) VALUES
      ('${OWNER}', 'owner@example.com', 'Ada',  'Obi',   2),
      ('${OTHER}', 'other@example.com', 'Musa', 'Bello', 2);
    INSERT INTO wallets (user_id, balance) VALUES ('${OWNER}', '1000.00'), ('${OTHER}', '2000.00');
    INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider)
      VALUES ('${OWNER}', 'REF-OWNER', 'PP / ADA OBI', '${OWNED_NUMBER}', '9PSB', 'psb');
  `);
  vi.restoreAllMocks();
});

describe("a credit that CAN be attributed is credited exactly once", () => {
  it("credits the owning wallet and records the idempotency marker", async () => {
    const { provider } = stubProvider({ providerRef: "NIP-OK-1", accountNumber: OWNED_NUMBER, amount: "5000" });
    const res = await deliver(provider);

    expect(res.statusCode).toBe(200);
    expect(await balanceOf(OWNER)).toBe("6000.00");
    // Untouched — attribution went to exactly one wallet.
    expect(await balanceOf(OTHER)).toBe("2000.00");

    const log = await client.query<{ status: string }>(`SELECT status FROM webhook_logs WHERE event_ref = 'NIP-OK-1'`);
    expect(log.rows[0].status).toBe("processed");
    expect(await storage.listQuarantinedCredits()).toHaveLength(0);
  });

  /*
   * ── Post No Debit: inbound money is HELD, not banked and not refused ────────
   *
   * Crediting a PND'd wallet would be defensible — the outbound block would freeze the
   * money there — and it is the wrong call. Once money is in the spendable balance it is
   * commingled, and a later lawful payout, card auto-debit or maintenance fee would draw
   * against funds that may have to be returned to the sender. Unpicking whose naira was
   * whose after the fact is exactly the problem a suspense register exists to prevent.
   */
  it("holds an inbound credit in escrow instead of crediting a PND'd wallet", async () => {
    await client.exec(`UPDATE users SET pnd_restricted_at = now() WHERE id = '${OWNER}'`);
    const { provider } = stubProvider({ providerRef: "NIP-PND-1", accountNumber: OWNED_NUMBER, amount: "5000" });

    const res = await deliver(provider);

    // Acked, so the provider stops retrying — the money IS recorded, just not banked.
    expect(res.statusCode).toBe(200);
    expect(await balanceOf(OWNER)).toBe("1000.00");

    const held = await storage.listQuarantinedCredits();
    expect(held).toHaveLength(1);
    expect(held[0].reason).toBe("pnd_restricted");
    // The GROSS amount. No inbound fee is taken on money we are not crediting — charging a
    // fee to hold somebody's own funds would be indefensible, and would need reversing on
    // release.
    expect(Number(held[0].amount)).toBe(5000);
    // Attributable, so releasing it later is an action that already exists.
    expect(held[0].accountNumber).toBe(OWNED_NUMBER);
  });

  it("marks the webhook skipped rather than failed, so it is not redelivered forever", async () => {
    /*
     * The opposite choice from the unattributable branch, which releases the ref precisely
     * so the provider tries again. Here the money is durably in escrow, so there is nothing
     * to retry and the ref stays locked.
     */
    await client.exec(`UPDATE users SET pnd_restricted_at = now() WHERE id = '${OWNER}'`);
    const { provider } = stubProvider({ providerRef: "NIP-PND-2", accountNumber: OWNED_NUMBER, amount: "5000" });
    await deliver(provider);

    const log = await client.query<{ status: string }>(
      `SELECT status FROM webhook_logs WHERE event_ref = 'NIP-PND-2'`,
    );
    expect(log.rows[0].status).toBe("skipped");
  });

  it("credits normally once PND is lifted", async () => {
    await client.exec(`UPDATE users SET pnd_restricted_at = now() WHERE id = '${OWNER}'`);
    await deliver(stubProvider({ providerRef: "NIP-PND-3", accountNumber: OWNED_NUMBER, amount: "5000" }).provider);
    expect(await balanceOf(OWNER)).toBe("1000.00");

    await client.exec(`UPDATE users SET pnd_restricted_at = NULL WHERE id = '${OWNER}'`);
    await deliver(stubProvider({ providerRef: "NIP-PND-4", accountNumber: OWNED_NUMBER, amount: "5000" }).provider);
    expect(await balanceOf(OWNER)).toBe("6000.00");
  });

  it("a redelivery of the same reference does not credit again", async () => {
    const first = stubProvider({ providerRef: "NIP-DUP-1", accountNumber: OWNED_NUMBER, amount: "5000" });
    await deliver(first.provider);
    expect(await balanceOf(OWNER)).toBe("6000.00");

    const second = stubProvider({ providerRef: "NIP-DUP-1", accountNumber: OWNED_NUMBER, amount: "5000" });
    const res = await deliver(second.provider);

    // Acked as success — 9PSB §9a requires that for a duplicate — but no second credit.
    expect(res.statusCode).toBe(200);
    expect(await balanceOf(OWNER)).toBe("6000.00");

    /*
     * And the redelivery is now RECORDED. `webhook_replay_attempt` existed in the event
     * vocabulary and had never once been raised, so there was no data on how often
     * providers re-send settled events — the only thing that distinguishes a normal retry
     * from someone replaying a captured webhook at us.
     */
    const replay = await client.query<{ type: string; severity: string }>(
      `SELECT type, severity FROM security_events WHERE type = 'webhook_replay_attempt'`,
    );
    expect(replay.rows).toHaveLength(1);
    /*
     * Low, forced down from the type's "high" default. At high this emails the
     * administrator on every provider retry, which teaches whoever reads those emails to
     * filter them — including the ones that matter.
     */
    expect(replay.rows[0].severity).toBe("low");
  });

  it("a credit already applied by another path is settled, not retried for ever", async () => {
    /*
     * The card redirect-callback path got there first: the marker exists, but this
     * delivery's `already` SELECT is a read and cannot see a concurrent writer, so the
     * insert is what discovers it.
     *
     * Simulated by pre-inserting the marker AND removing the row the SELECT would find —
     * impossible to do honestly, so instead the marker is inserted and the credit is
     * expected to be refused by the unique index. Before this change that refusal threw,
     * was logged as a generic exception, and RELEASED the mutex ref, so the provider
     * retried into the same race indefinitely.
     */
    const ref = "NIP-RACE-1";
    const marker = creditNoteTag({ kind: "bank_credit", provider: "psb", reference: ref });
    await client.query(
      `INSERT INTO transactions (to_wallet_id, type, direction, amount, note)
       SELECT id, 'funding', 'credit', '5000.00', $1 FROM wallets WHERE user_id = $2`,
      [marker, OWNER],
    );
    const balanceBefore = await balanceOf(OWNER);

    const { provider } = stubProvider({ providerRef: ref, accountNumber: OWNED_NUMBER, amount: "5000" });
    await deliver(provider);

    // No second credit...
    expect(await balanceOf(OWNER)).toBe(balanceBefore);
    // ...and the reference stays LOCKED, which is what ends the retry loop.
    const log = await client.query<{ status: string; event_ref: string }>(
      `SELECT status, event_ref FROM webhook_logs WHERE event_ref = $1`,
      [ref],
    );
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0].status).toBe("processed");
    expect(log.rows[0].event_ref).toBe(ref);
    expect(log.rows[0].event_ref).not.toContain("released:");
  });
});

describe("a credit that CANNOT be attributed is quarantined, not dropped", () => {
  it("holds a credit to a number no active account claims", async () => {
    const { provider } = stubProvider({
      providerRef: "NIP-UNKNOWN-1",
      accountNumber: UNKNOWN_NUMBER,
      amount: "19000",
      senderName: "GODSON EMEKA",
      senderAccountNumber: "0123456789",
      senderBank: "GTBank",
    });
    await deliver(provider);

    // Nobody was credited.
    expect(await balanceOf(OWNER)).toBe("1000.00");
    expect(await balanceOf(OTHER)).toBe("2000.00");

    // But the money is on a list, with everything needed to trace it.
    const held = await storage.listQuarantinedCredits();
    expect(held).toHaveLength(1);
    expect(held[0].amount).toBe("19000.00");
    expect(held[0].accountNumber).toBe(UNKNOWN_NUMBER);
    expect(held[0].reason).toBe("no_active_account");
    expect(held[0].senderName).toBe("GODSON EMEKA");
    expect(held[0].senderBank).toBe("GTBank");
    expect(held[0].providerRef).toBe("NIP-UNKNOWN-1");

    // And a human was paged.
    const alert = await client.query<{ severity: string; details: string }>(
      `SELECT severity, details FROM security_events WHERE type = 'inbound_credit_quarantined'`,
    );
    expect(alert.rows).toHaveLength(1);
    expect(alert.rows[0].severity).toBe("critical");
    expect(alert.rows[0].details).toContain(UNKNOWN_NUMBER);
  });

  it("holds a credit to a number two customers claim, and says it was AMBIGUOUS", async () => {
    /*
     * The incident's data: two active rows on one number. Inserted directly because the
     * unique index this change adds makes it unreachable going forward — but every
     * database that had the defect already contains rows like these.
     */
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider)
      VALUES ('${OWNER}', 'REF-SHARED-1', 'PP / ADA OBI',   '${CONTESTED_NUMBER}', 'Wema Bank (Dev)', 'psb'),
             ('${OTHER}', 'REF-SHARED-2', 'PP / MUSA BELLO','${CONTESTED_NUMBER}', 'Wema Bank (Dev)', 'psb');
    `);

    const { provider } = stubProvider({
      providerRef: "NIP-AMBIG-1",
      accountNumber: CONTESTED_NUMBER,
      amount: "500",
    });
    await deliver(provider);

    /*
     * Neither claimant was credited. This is the entire point: picking "the first matching
     * row" would have paid one of them with the other's money, and clawing that back means
     * taking money off somebody who did nothing wrong.
     */
    expect(await balanceOf(OWNER)).toBe("1000.00");
    expect(await balanceOf(OTHER)).toBe("2000.00");

    const held = await storage.listQuarantinedCredits();
    expect(held).toHaveLength(1);
    expect(held[0].reason).toBe("ambiguous_account");
    expect(held[0].amount).toBe("500.00");
  });

  it("releases the reference so the provider retries, but alerts only once", async () => {
    const make = () =>
      stubProvider({ providerRef: "NIP-RETRY-1", accountNumber: UNKNOWN_NUMBER, amount: "750" }).provider;

    await deliver(make());
    /*
     * The failed reference is renamed out of the way on purpose: leaving it locked would
     * answer the provider's retry with "duplicate, success" and the deposit would be
     * dropped permanently. Renaming keeps the audit row while freeing the ref.
     */
    const released = await client.query<{ event_ref: string; status: string }>(
      `SELECT event_ref, status FROM webhook_logs WHERE status = 'failed'`,
    );
    expect(released.rows).toHaveLength(1);
    expect(released.rows[0].event_ref).toContain("released:");

    await deliver(make());
    await deliver(make());

    // One row, three sightings — not three rows for an operator to pay three times.
    const held = await storage.listQuarantinedCredits();
    expect(held).toHaveLength(1);
    expect(held[0].attempts).toBe(3);

    // And exactly one page, on the first sighting.
    const alerts = await client.query<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM security_events WHERE type = 'inbound_credit_quarantined'`,
    );
    expect(Number(alerts.rows[0].n)).toBe(1);
  });

  it("never quarantines a credit the provider would not confirm an amount for", async () => {
    /*
     * An unpriced inflow is NOT the same as an unattributable one, and must not land on
     * the reconciliation queue as though somebody could act on it. There is no
     * authoritative figure, so there is nothing to hold: it is refused earlier, before
     * attribution is even attempted.
     */
    const { provider, confirmAmount } = stubProvider({
      providerRef: "NIP-NOAMT-1",
      accountNumber: UNKNOWN_NUMBER,
    });
    confirmAmount.value = undefined;
    await deliver(provider);

    expect(await storage.listQuarantinedCredits()).toHaveLength(0);
    const log = await client.query<{ event_type: string }>(
      `SELECT event_type FROM webhook_logs WHERE status = 'failed'`,
    );
    expect(log.rows[0].event_type).toContain("no_confirmed_amount");
  });
});

describe("a broken mutex is not mistaken for a duplicate", () => {
  it("answers 500 and credits nothing when the idempotency claim fails for a non-duplicate reason", async () => {
    /*
     * The `catch` around the mutex insert used to have no condition, so ANY failure —
     * database unreachable, connection killed mid-statement, a column missing after a bad
     * deploy — was read as "already processed". The event was then acked, the provider
     * stopped retrying, and the deposit was silently lost.
     *
     * Simulated by dropping the table the mutex lives in, which produces exactly the
     * shape of failure that matters: a real error that is NOT SQLSTATE 23505.
     */
    await client.exec(`ALTER TABLE webhook_logs RENAME TO webhook_logs_hidden;`);
    try {
      const { provider } = stubProvider({
        providerRef: "NIP-BROKEN-1",
        accountNumber: OWNED_NUMBER,
        amount: "5000",
      });
      const res = await deliver(provider);

      /*
       * 500, not 200. The provider retries — 9PSB up to 5 times — which is precisely the
       * behaviour wanted while our database is unwell: nothing credited, nothing acked,
       * and the event comes back when we are healthy.
       */
      expect(res.statusCode).toBe(500);
      expect(await balanceOf(OWNER)).toBe("1000.00");
      const credits = await client.query<{ n: number | string }>(`SELECT COUNT(*) AS n FROM transactions`);
      expect(Number(credits.rows[0].n)).toBe(0);
    } finally {
      await client.exec(`ALTER TABLE webhook_logs_hidden RENAME TO webhook_logs;`);
    }
  });
});
