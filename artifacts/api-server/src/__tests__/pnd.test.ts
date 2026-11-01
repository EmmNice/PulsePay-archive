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

const cardCalls: Array<{ kind: string; userId?: string; cardId?: string; reason?: string; override?: boolean }> = [];
let freezeShouldThrow = false;
vi.mock("../cards/lifecycle", () => ({
  async freezeAllCardsForUser(opts: any) {
    if (freezeShouldThrow) throw new Error("issuer unreachable");
    cardCalls.push({ kind: "freezeAll", userId: opts.userId, reason: opts.reason });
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
    CREATE TABLE users (security_restriction text, duress_pin_hash text, 
      id varchar PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 1,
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

describe("evaluateSpend", () => {
  it("refuses any outbound payment while PND is in force", () => {
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    expect(r?.code).toBe("ACCOUNT_PND");
    expect(r?.limit).toBe(0);
    expect(r?.message).toBe(PND_CUSTOMER_MESSAGE);
  });

  it("offers no retry time, because PND does not expire", () => {
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    expect(r?.retryAt).toBeUndefined();
  });

  it("takes precedence over a PIN lock, so the customer is not told to wait 24 hours", () => {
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
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    expect(r?.message).not.toMatch(/mule|fraud|investigat|report/i);
    expect(r?.message.toLowerCase()).toContain("paid in");
  });

  it("allows payments when PND is not set", () => {
    expect(evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: null })).toBeNull();
  });

  it("is a distinct code from the PIN restriction", () => {
    const pnd = evaluateSpend({ tier: 1, amount: 100, spent: 0, pndRestrictedAt: new Date() });
    const pin = evaluateSpend({ tier: 1, amount: 100, spent: 0, isManuallyLocked: true });
    expect(pnd?.code).not.toBe(pin?.code);
  });
});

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
    await setPnd({ userId: USER, restricted: true, reason: "first application", actorId: "a1", provider: "psb" });
    await setPnd({ userId: USER, restricted: false, reason: "lifted in error", actorId: "a1", provider: "psb" });
    await setPnd({ userId: USER, restricted: true, reason: "re-applied, same case", actorId: "a2", provider: "psb" });

    const logs = await rows(`SELECT operation FROM compliance_sync_logs ORDER BY id`);
    expect(logs.map((l) => l.operation)).toEqual(["pnd_apply", "pnd_lift", "pnd_apply"]);
  });
});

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
    const { customerMayUnfreeze } = await import("../cards/status.js");
    expect(customerMayUnfreeze("PND")).toBe(false);
  });

  it("releases only the cards PND froze, never a fraud or arrears hold", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "under review", actorId: "a1", provider: "psb" });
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
    freezeShouldThrow = true;
    const result = await setPnd({
      userId: USER, restricted: true, reason: "issuer down but restrict anyway",
      actorId: "a1", provider: "psb",
    });

    expect(result.alreadyInState).toBe(false);
    expect(result.cardsAffected).toBe(0);
    expect((await pndStateFor(USER)).restricted).toBe(true);
    await expect(
      testDb.transaction(async (tx: any) =>
        assertSpendWithinLimits(tx, { userId: USER, walletId: WALLET, amount: 1_000 }),
      ),
    ).rejects.toThrow(LimitExceededError);
  });

  it("surfaces a live card on a restricted account for reconciliation", async () => {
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

describe("the 9PSB restriction adapter", () => {
  it("reports nothing is owed to the bank, because 9PSB enforce PND our side", async () => {
    expect(psbRestrictionProvider.supportsRestrictions()).toBe(false);
    const outcome = await psbRestrictionProvider.applyRestriction({
      userId: USER, accountNumber: "1234567890", reason: "x",
    });
    expect(outcome.status).toBe("not_required");
    expect(outcome.status === "not_required" && outcome.note).not.toMatch(/contact|directly|raise/i);
    expect(outcome.status === "not_required" && outcome.note).toMatch(/escrow/i);
    expect(outcome.status === "not_required" && outcome.note).toMatch(/card/i);
  });
});

describe("drainRestrictionSync", () => {
  it("settles a 9PSB row as not_required, with nothing left open", async () => {
    await setPnd({ userId: USER, restricted: true, reason: "fraud report", actorId: "a1", provider: "psb" });

    const stats = await drainRestrictionSync();
    expect(stats).toMatchObject({ claimed: 1, notRequired: 1, failed: 0, retrying: 0 });

    const [log] = await rows(`SELECT * FROM compliance_sync_logs`);
    expect(log.status).toBe("not_required");
    expect(log.synced_at).not.toBeNull();
    expect((await drainRestrictionSync()).claimed).toBe(0);
  });

  it("RETRIES a provider with no adapter, rather than settling it", async () => {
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
    expect(nextRestrictionDelayMs(1)).toBe(RESTRICTION_BACKOFF_MS[0]);
  });

  it("gives up once the ladder is spent", () => {
    expect(nextRestrictionDelayMs(RESTRICTION_BACKOFF_MS.length + 1)).toBeNull();
    expect(RESTRICTION_MAX_ATTEMPTS).toBe(RESTRICTION_BACKOFF_MS.length + 1);
  });

  it("escalates to a human within the hour", () => {
    const total = RESTRICTION_BACKOFF_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(60 * 60_000);
  });
});
