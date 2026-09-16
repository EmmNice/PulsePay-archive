/**
 * Post No Debit.
 * ─────────────────────────────────────────────────────────────────────────────
 * Four properties, in descending order of how badly it hurts to get them wrong:
 *
 *  1. PND binds INSIDE the debit transaction, so a restriction applied while a payment
 *     is in flight still stops it. A pre-flight-only check can be outrun, which is the
 *     weakness `isSuspended` and `riskRating` still have.
 *  2. PND does not stop money coming IN — it is held, not refused, and never lost.
 *  3. Applying twice does not overwrite when the restriction started.
 *  4. The provider sync records `unsupported` truthfully rather than pretending.
 *
 * Runs against real Postgres (PGlite) for 1 and 3, because both are properties of a
 * transaction and a conditional UPDATE respectively — asserted against a fake they
 * would be assertions about the fake.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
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

/**
 * Captured card lifecycle calls.
 *
 * Mocked rather than left live because `transition` calls the card issuer over the
 * network. What is under test is that PND reaches for the freeze at all, with the right
 * reason and scope — not the issuer conversation, which has its own suite.
 */
const cardCalls: Array<{ kind: string; userId?: string; cardId?: string; reason?: string; override?: boolean }> = [];
let freezeShouldThrow = false;
vi.mock("../cards/lifecycle", () => ({
  async freezeAllCardsForUser(opts: any) {
    if (freezeShouldThrow) throw new Error("issuer unreachable");
    cardCalls.push({ kind: "freezeAll", userId: opts.userId, reason: opts.reason });
    // One result per live card, which is what the real function returns.
    const res = await client.query<{ card_id: string }>(
      `SELECT card_id FROM virtual_cards WHERE user_id = '${opts.userId}' AND status IN ('active','unfreeze_pending')`,
    );
    for (const row of res.rows) {
      await client.exec(
        `UPDATE virtual_cards SET status = 'frozen', freeze_reason = '${opts.reason}' WHERE card_id = '${row.card_id}'`,
      );
    }
    return res.rows.map((r) => ({ cardId: r.card_id, status: "frozen" }));
  },
  async transition(req: any) {
    cardCalls.push({ kind: req.action, cardId: req.cardId, override: req.overridePolicy });
    await client.exec(
      `UPDATE virtual_cards SET status = 'active', freeze_reason = NULL WHERE card_id = '${req.cardId}'`,
    );
    return { cardId: req.cardId, status: "active" };
  },
}));

const { evaluateSpend, assertSpendWithinLimits, LimitExceededError } = await import("../limits.js");
const {
  setPnd,
  pndStateFor,
  pndCardsNeedingFreeze,
  PND_CUSTOMER_MESSAGE,
  psbRestrictionProvider,
  drainRestrictionSync,
  nextRestrictionDelayMs,
  RESTRICTION_BACKOFF_MS,
  RESTRICTION_MAX_ATTEMPTS,
} = await import("../pnd.js");
const {
  PND_COLUMNS_SQL,
  PND_INDEX_SQL,
  CREATE_COMPLIANCE_SYNC_LOGS_SQL,
  COMPLIANCE_SYNC_LOGS_INDEXES_SQL,
} = await import("../migrate_pnd.js");

const USER = "u-pnd";
const WALLET = 1;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 1,
      effective_tier text,
      account_type text DEFAULT 'INDIVIDUAL',
      reactivation_limit_until timestamp,
      account_locked_until timestamp,
      is_manually_locked boolean NOT NULL DEFAULT false,
      transfer_hold_until timestamp,
      transfer_hold_reason text,
      -- The Premium VIP per-user grant. assertSpendWithinLimits reads these inside the debit
      -- transaction, so their absence fails the query rather than the PND check under test.
      premium_vip_daily_ngn numeric(14,2),
      premium_vip_per_txn_ngn numeric(14,2),
      premium_vip_balance_uncapped boolean NOT NULL DEFAULT false,
      updated_at timestamp,
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      balance numeric(14,2) NOT NULL DEFAULT '0.00',
      currency text DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      from_wallet_id integer,
      to_wallet_id integer,
      type text NOT NULL,
      amount numeric(14,2) NOT NULL,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp NOT NULL DEFAULT now(),
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE card_settings (
      id serial PRIMARY KEY, key text NOT NULL UNIQUE, value text NOT NULL,
      description text, updated_at timestamp, updated_by text
    );
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      card_id text NOT NULL UNIQUE,
      status text NOT NULL DEFAULT 'active',
      freeze_reason text
    );
  `);
  // The production DDL verbatim, so a drift between it and this suite cannot go green.
  for (const sql of PND_COLUMNS_SQL) await client.exec(sql);
  await client.exec(PND_INDEX_SQL);
  await client.exec(CREATE_COMPLIANCE_SYNC_LOGS_SQL);
  for (const sql of COMPLIANCE_SYNC_LOGS_INDEXES_SQL) await client.exec(sql);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM virtual_cards;
    DELETE FROM compliance_sync_logs;
    DELETE FROM transactions;
    DELETE FROM wallets;
    DELETE FROM users;
    INSERT INTO users (id, kyc_tier) VALUES ('${USER}', 1);
    INSERT INTO wallets (id, user_id, balance) VALUES (${WALLET}, '${USER}', '500000.00');
    SELECT setval('wallets_id_seq', 1);
  `);
  cardCalls.length = 0;
  freezeShouldThrow = false;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function rows(sql: string): Promise<any[]> {
  return (await client.query(sql)).rows as any[];
}

// ── 1. The decision ──────────────────────────────────────────────────────────

describe("evaluateSpend", () => {
  it("refuses any outbound payment while PND is in force", () => {
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    expect(r?.code).toBe("ACCOUNT_PND");
    expect(r?.limit).toBe(0);
    expect(r?.message).toBe(PND_CUSTOMER_MESSAGE);
  });

  it("offers no retry time, because PND does not expire", () => {
    /*
     * A `retryAt` would tell the customer to come back at a time when they will hit the
     * identical refusal. PND ends when a human lifts it.
     */
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    expect(r?.retryAt).toBeUndefined();
  });

  it("takes precedence over a PIN lock, so the customer is not told to wait 24 hours", () => {
    /*
     * A PND'd account that also has a PIN lock must report the PND. "Try again in 24
     * hours" is a promise the payment will then go through, and it will not.
     */
    const r = evaluateSpend({
      tier: 1,
      amount: 100,
      spent: 0,
      pndRestrictedAt: new Date(),
      transfersRestrictedUntil: new Date(Date.now() + 86_400_000),
      isManuallyLocked: true,
    });
    expect(r?.code).toBe("ACCOUNT_PND");
  });

  it("does not leak the internal reason to the customer", () => {
    // The stored reason is written for a compliance file. Showing it discloses the
    // investigation and invites the subject to work around it.
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    expect(r?.message).not.toMatch(/mule|fraud|investigat|report/i);
    // And it does say money can still come in, which is the part that reduces panic.
    expect(r?.message.toLowerCase()).toContain("paid in");
  });

  it("allows payments when PND is not set", () => {
    expect(evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: null })).toBeNull();
  });

  it("is a distinct code from the PIN restriction", () => {
    // Collapsing the two would put "contact support to reset your PIN" in front of
    // somebody under investigation.
    const pnd = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    const pin = evaluateSpend({ tier: 1, amount: 100, spent: 0, isManuallyLocked: true });
    expect(pnd?.code).not.toBe(pin?.code);
  });
});

// ── 2. It binds inside the debit transaction ─────────────────────────────────

describe("assertSpendWithinLimits", () => {
  it("refuses a debit for a PND'd account", async () => {
    await client.exec(`UPDATE users SET pnd_restricted_at = now() WHERE id = '${USER}'`);
    await expect(
      testDb.transaction(async (tx: any) =>
        assertSpendWithinLimits(tx, { userId: USER, walletId: WALLET, amount: 1_000 }),
      ),
    ).rejects.toThrow(LimitExceededError);
  });

  it("reads PND from the database inside the transaction, not from a caller-supplied value", async () => {
    /*
     * The property a pre-flight middleware cannot give: a request that passed
     * `enforceKycLimits` before PND was applied is still stopped, because the flag is
     * re-read under the advisory lock rather than carried from the middleware. This is the
     * weakness `isSuspended` and `riskRating` retain — both are checked only in pre-flight.
     *
     * Asserted by giving `assertSpendWithinLimits` nothing but ids: the restriction is set
     * in the database and NOT passed in, so a rejection can only come from a read performed
     * inside the transaction.
     *
     * A first draft of this test applied the restriction with `client.exec` from inside the
     * transaction to simulate a concurrent admin. That DEADLOCKED — PGlite is a
     * single-connection Postgres, so the write waited on the transaction that was waiting on
     * it, and it hung the whole file for ten minutes. Genuine cross-connection contention
     * cannot be expressed here; limits.test.ts documents the same limitation for the
     * advisory lock, and the guarantee under test is Postgres's, not ours.
     */
    await client.exec(`UPDATE users SET pnd_restricted_at = now() WHERE id = '${USER}'`);
    let rejected: unknown = null;
    try {
      await testDb.transaction(async (tx: any) => {
        await assertSpendWithinLimits(tx, { userId: USER, walletId: WALLET, amount: 1_000 });
      });
    } catch (err) {
      rejected = err;
    }
    expect(rejected).toBeInstanceOf(LimitExceededError);
    expect((rejected as any).rejection.code).toBe("ACCOUNT_PND");
  });

  it("names the PND column in the in-transaction read", async () => {
    /*
     * The structural half of the guarantee above, and the one that would catch somebody
     * removing the column from the select while leaving the branch in `evaluateSpend` — which
     * would silently pass `undefined` and let every PND'd payment through.
     */
    const { readFileSync } = await import("fs");
    const src = readFileSync(new URL("../limits.ts", import.meta.url), "utf8");
    const fn = src.slice(src.indexOf("export async function assertSpendWithinLimits"));
    expect(fn).toContain("pndRestrictedAt: users.pndRestrictedAt");
    expect(fn.indexOf("pndRestrictedAt: users.pndRestrictedAt")).toBeLessThan(fn.indexOf("evaluateSpend("));
  });

  it("permits the same debit once PND is lifted", async () => {
    await client.exec(`UPDATE users SET pnd_restricted_at = now() WHERE id = '${USER}'`);
    await client.exec(`UPDATE users SET pnd_restricted_at = NULL WHERE id = '${USER}'`);
    await expect(
      testDb.transaction(async (tx: any) =>
        assertSpendWithinLimits(tx, { userId: USER, walletId: WALLET, amount: 1_000 }),
      ),
    ).resolves.toBeUndefined();
  });
});

// ── 3. Applying and lifting ──────────────────────────────────────────────────

describe("setPnd", () => {
  it("restricts the account and queues the provider sync in one transaction", async () => {
    const result = await setPnd({
      userId: USER,
      restricted: true,
      reason: "NIBSS fraud report 4471",
      actorId: "admin-1",
      provider: "psb",
      accountNumber: "1234567890",
    });

    expect(result.alreadyInState).toBe(false);
    expect(result.syncLogId).toBeGreaterThan(0);

    const state = await pndStateFor(USER);
    expect(state.restricted).toBe(true);
    expect(state.reason).toBe("NIBSS fraud report 4471");
    expect(state.appliedBy).toBe("admin-1");

    const [log] = await rows(`SELECT * FROM compliance_sync_logs`);
    expect(log.operation).toBe("pnd_apply");
    expect(log.status).toBe("pending");
    expect(log.actor_id).toBe("admin-1");
    expect(log.detail.accountNumber).toBe("1234567890");
  });

  it("stores no KYC data in the sync log", async () => {
    /*
     * The sync payload must never become a second copy of identity data with its own
     * retention problem — the provider call rebuilds what it needs from `users` at send
     * time, exactly as card_kyc_sync does.
     */
    await setPnd({
      userId: USER, restricted: true, reason: "court order 2026/114",
      actorId: "admin-1", provider: "psb", accountNumber: "1234567890",
    });
    const [log] = await rows(`SELECT detail FROM compliance_sync_logs`);
    const keys = Object.keys(log.detail);
    expect(keys.sort()).toEqual(["accountNumber", "reason"]);
    expect(JSON.stringify(log.detail)).not.toMatch(/bvn|nin|document|image/i);
  });

  it("does not overwrite when the restriction started if applied twice", async () => {
    /*
     * When PND began is the fact a court order or a NIBSS report is measured against.
     * A second officer clicking apply must not silently reset it to today.
     */
    await client.exec(
      `UPDATE users SET pnd_restricted_at = now() - interval '10 days', pnd_reason = 'first' WHERE id = '${USER}'`,
    );
    const before = (await pndStateFor(USER)).since!;

    const second = await setPnd({
      userId: USER, restricted: true, reason: "second officer, same case",
      actorId: "admin-2", provider: "psb",
    });

    expect(second.alreadyInState).toBe(true);
    expect(second.syncLogId).toBeNull();
    const after = await pndStateFor(USER);
    expect(after.since!.getTime()).toBe(before.getTime());
    expect(after.reason).toBe("first");
    // And no duplicate sync row was queued.
    expect(await rows(`SELECT id FROM compliance_sync_logs`)).toHaveLength(0);
  });

  it("reports already-in-state when lifting an unrestricted account", async () => {
    const r = await setPnd({
      userId: USER, restricted: false, reason: "nothing to lift",
      actorId: "admin-1", provider: "psb",
    });
    expect(r.alreadyInState).toBe(true);
  });

  it("clears the reason and the actor on lift", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "under review", actorId: "admin-1", provider: "psb" });
    await setPnd({ userId: USER, restricted: false, reason: "review completed, cleared", actorId: "admin-2", provider: "psb" });

    const state = await pndStateFor(USER);
    expect(state).toEqual({ restricted: false, since: null, reason: null, appliedBy: null });
  });

  it("records apply and lift as separate rows, in sequence", async () => {
    /*
     * Deliberately not unique on (user_id, provider, operation). PND is applied and lifted
     * repeatedly over an account's life, and a unique constraint would discard the second
     * application — the one that matters, because it means the first lift was wrong.
     */
    await setPnd({ userId: USER, restricted: true, reason: "first application", actorId: "a1", provider: "psb" });
    await setPnd({ userId: USER, restricted: false, reason: "lifted in error", actorId: "a1", provider: "psb" });
    await setPnd({ userId: USER, restricted: true, reason: "re-applied, same case", actorId: "a2", provider: "psb" });

    const logs = await rows(`SELECT operation FROM compliance_sync_logs ORDER BY id`);
    expect(logs.map((l) => l.operation)).toEqual(["pnd_apply", "pnd_lift", "pnd_apply"]);
  });
});

// ── 3b. The cards ────────────────────────────────────────────────────────────
//
// Blocking naira debits does nothing about a card that is ALREADY funded: those dollars
// sit at the issuer and are spendable at any merchant in the world without a request ever
// reaching PulsePay. There is no route to guard, so no middleware and no branch in
// evaluateSpend can help. 9PSB have confirmed enforcement is entirely ours, so nothing
// sits behind this — a PND that leaves funded cards live stops the smaller half of the
// outflow and reports success.

describe("PND and virtual cards", () => {
  beforeEach(async () => {
    await client.exec(
      `INSERT INTO virtual_cards (user_id, card_id, status) VALUES ('${USER}', 'card-1', 'active'), ('${USER}', 'card-2', 'active')`,
    );
  });

  it("freezes every live card when PND is applied", async () => {
    const result = await setPnd({
      userId: USER, restricted: true, reason: "NIBSS fraud report",
      actorId: "admin-1", provider: "psb",
    });

    expect(result.cardsAffected).toBe(2);
    expect(cardCalls).toEqual([{ kind: "freezeAll", userId: USER, reason: "PND" }]);
    const cards = await rows(`SELECT status, freeze_reason FROM virtual_cards ORDER BY card_id`);
    expect(cards.map((c) => c.status)).toEqual(["frozen", "frozen"]);
    expect(cards.map((c) => c.freeze_reason)).toEqual(["PND", "PND"]);
  });

  it("uses a freeze reason the customer cannot lift themselves", async () => {
    /*
     * CUSTOMER_LIFTABLE is an allowlist of one ("CUSTOMER"), so PND is non-liftable
     * automatically — but the property is worth pinning, because a PND the subject can
     * clear from their own app is not a restriction.
     */
    const { customerMayUnfreeze } = await import("../cards/status.js");
    expect(customerMayUnfreeze("PND")).toBe(false);
  });

  it("releases only the cards PND froze, never a fraud or arrears hold", async () => {
    /*
     * Lifting a compliance restriction says nothing about a fraud hold, unpaid arrears, a
     * reported device compromise, or a freeze the customer applied themselves. A blanket
     * unfreeze would quietly clear all of them.
     */
    await setPnd({ userId: USER, restricted: true, reason: "under review", actorId: "a1", provider: "psb" });
    // A third card, frozen for a different reason entirely.
    await client.exec(
      `INSERT INTO virtual_cards (user_id, card_id, status, freeze_reason) VALUES ('${USER}', 'card-3', 'frozen', 'FRAUD_ENGINE')`,
    );
    cardCalls.length = 0;

    const lift = await setPnd({
      userId: USER, restricted: false, reason: "review completed, cleared",
      actorId: "a2", provider: "psb",
    });

    expect(lift.cardsAffected).toBe(2);
    expect(cardCalls.every((c) => c.kind === "UNFREEZE")).toBe(true);
    expect(cardCalls.map((c) => c.cardId).sort()).toEqual(["card-1", "card-2"]);

    const fraudCard = (await rows(`SELECT status, freeze_reason FROM virtual_cards WHERE card_id = 'card-3'`))[0];
    expect(fraudCard.status).toBe("frozen");
    expect(fraudCard.freeze_reason).toBe("FRAUD_ENGINE");
  });

  it("overrides the unfreeze policy, because PND is not a customer freeze", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "under review", actorId: "a1", provider: "psb" });
    cardCalls.length = 0;
    await setPnd({ userId: USER, restricted: false, reason: "cleared by compliance", actorId: "a1", provider: "psb" });
    expect(cardCalls.every((c) => c.override === true)).toBe(true);
  });

  it("keeps the wallet restriction even when the card freeze fails", async () => {
    /*
     * The wallet lock is committed before the issuer is called, and must survive the call
     * failing. Reporting failure to the admin would tempt a retry — and a retry hits
     * `alreadyInState` and does nothing at all, leaving them worse off than the honest
     * partial success.
     */
    freezeShouldThrow = true;
    const result = await setPnd({
      userId: USER, restricted: true, reason: "issuer down but restrict anyway",
      actorId: "a1", provider: "psb",
    });

    expect(result.alreadyInState).toBe(false);
    expect(result.cardsAffected).toBe(0);
    expect((await pndStateFor(USER)).restricted).toBe(true);
    // And the wallet is genuinely restricted, not merely flagged.
    await expect(
      testDb.transaction(async (tx: any) =>
        assertSpendWithinLimits(tx, { userId: USER, walletId: WALLET, amount: 1_000 }),
      ),
    ).rejects.toThrow(LimitExceededError);
  });

  it("surfaces a live card on a restricted account for reconciliation", async () => {
    /*
     * The recovery path for the case above, and for a card created before PND existed. A
     * non-empty result means a restricted customer can still spend, so it belongs on a
     * dashboard rather than in a log line nobody tails.
     */
    freezeShouldThrow = true;
    await setPnd({ userId: USER, restricted: true, reason: "issuer down", actorId: "a1", provider: "psb" });

    const stranded = await pndCardsNeedingFreeze();
    expect(stranded).toHaveLength(2);
    expect(stranded[0].userId).toBe(USER);
  });

  it("reports nothing to reconcile once the cards are frozen", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "under review", actorId: "a1", provider: "psb" });
    expect(await pndCardsNeedingFreeze()).toHaveLength(0);
  });

  it("does not touch cards when the account was already restricted", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "first", actorId: "a1", provider: "psb" });
    cardCalls.length = 0;
    const second = await setPnd({ userId: USER, restricted: true, reason: "second officer", actorId: "a2", provider: "psb" });
    expect(second.alreadyInState).toBe(true);
    expect(second.cardsAffected).toBe(0);
    expect(cardCalls).toHaveLength(0);
  });
});

// ── 4. The provider side ─────────────────────────────────────────────────────

describe("the 9PSB restriction adapter", () => {
  it("reports nothing is owed to the bank, because 9PSB enforce PND our side", async () => {
    /*
     * 9PSB have confirmed PND is PulsePay's to enforce: money may arrive, and stopping it
     * leaving is our job, with no endpoint to call.
     *
     * `not_required` rather than `unsupported`, and the difference is operational. An
     * earlier draft returned `unsupported` with "apply the restriction with 9PSB directly",
     * which would have sent a compliance officer to the bank on every single PND for a
     * control the bank does not hold.
     */
    expect(psbRestrictionProvider.supportsRestrictions()).toBe(false);
    const outcome = await psbRestrictionProvider.applyRestriction({
      userId: USER, accountNumber: "1234567890", reason: "x",
    });
    expect(outcome.status).toBe("not_required");
    // Must NOT instruct anybody to contact the bank.
    expect(outcome.status === "not_required" && outcome.note).not.toMatch(/contact|directly|raise/i);
    // And must name the three things that ARE in force, so the record is self-explaining.
    expect(outcome.status === "not_required" && outcome.note).toMatch(/escrow/i);
    expect(outcome.status === "not_required" && outcome.note).toMatch(/card/i);
  });
});

describe("drainRestrictionSync", () => {
  it("settles a 9PSB row as not_required, with nothing left open", async () => {
    /*
     * Settled, not failed and not pending. The restriction is fully in force and the bank
     * has no part to play, so this row is COMPLETE — `synced_at` is stamped for exactly
     * that reason. Leaving it null would make "restrictions not yet confirmed" a query
     * that never empties, and every PND would sit in it looking broken.
     */
    await setPnd({ userId: USER, restricted: true, reason: "fraud report", actorId: "a1", provider: "psb" });

    const stats = await drainRestrictionSync();
    expect(stats).toMatchObject({ claimed: 1, notRequired: 1, failed: 0, retrying: 0 });

    const [log] = await rows(`SELECT * FROM compliance_sync_logs`);
    expect(log.status).toBe("not_required");
    expect(log.synced_at).not.toBeNull();
    // Terminal: a second pass does not pick it up again.
    expect((await drainRestrictionSync()).claimed).toBe(0);
  });

  it("RETRIES a provider with no adapter, rather than settling it", async () => {
    /*
     * The distinction that matters: a missing adapter is OUR configuration gap and a deploy
     * can fix it, unlike `not_required`, which is a settled fact about the provider.
     * Settling it would discard the record that a restriction was never mirrored anywhere.
     */
    await setPnd({ userId: USER, restricted: true, reason: "fraud report", actorId: "a1", provider: "mystery-bank" });
    const stats = await drainRestrictionSync();
    expect(stats).toMatchObject({ retrying: 1, notRequired: 0 });
    const [log] = await rows(`SELECT status, last_error FROM compliance_sync_logs`);
    expect(log.status).toBe("pending");
    expect(log.last_error).toContain("No restriction adapter");
  });

  it("counts the attempt at claim time", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "fraud report", actorId: "a1", provider: "psb" });
    await drainRestrictionSync();
    expect((await rows(`SELECT attempts FROM compliance_sync_logs`))[0].attempts).toBe(1);
  });

  it("leaves a row that is not yet due", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "fraud report", actorId: "a1", provider: "psb" });
    await client.exec(`UPDATE compliance_sync_logs SET next_attempt_at = now() + interval '1 hour'`);
    expect((await drainRestrictionSync()).claimed).toBe(0);
  });

  it("returns clean stats on an empty queue", async () => {
    expect(await drainRestrictionSync()).toEqual({
      claimed: 0, synced: 0, retrying: 0, failed: 0, notRequired: 0,
    });
  });
});

describe("the retry ladder", () => {
  it("waits the FIRST backoff step after the first failure", () => {
    // The off-by-one that made push's first backoff step unreachable for months.
    expect(nextRestrictionDelayMs(1)).toBe(RESTRICTION_BACKOFF_MS[0]);
  });

  it("gives up once the ladder is spent", () => {
    expect(nextRestrictionDelayMs(RESTRICTION_BACKOFF_MS.length + 1)).toBeNull();
    expect(RESTRICTION_MAX_ATTEMPTS).toBe(RESTRICTION_BACKOFF_MS.length + 1);
  });

  it("escalates to a human within the hour", () => {
    /*
     * Deliberately shorter than the email ladder. A restriction sync that has not landed
     * in an hour needs a person, and an operator who learns half a day later that a
     * restriction never reached the bank has been told too late.
     */
    const total = RESTRICTION_BACKOFF_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(60 * 60_000);
  });
});
