/**
 * Who may approve a refund, and who may not approve their own.
 * ─────────────────────────────────────────────────────────────────────────────
 * P3 of the refund hardening. P1 made the refund exactly-once at the database; this makes it
 * AUTHORISED. The two are independent: a perfectly idempotent refund that one person can both
 * originate and authorise is still self-authorised money movement.
 *
 * ## The gap this closes
 *
 * `refund_actioned_by` recorded who APPROVED. Nothing recorded who REQUESTED — so "the approver
 * must not be the requester" was not merely unenforced, it was UNENFORCEABLE, because the
 * information did not exist.
 *
 * It mattered most on one path. `POST /api/admin/transfers/:id/requery` lets an admin send
 * `{ forceReverse: true }` to flag a refund for a transfer THE PROVIDER HAS NO RECORD OF —
 * deliberately, because sometimes that is the right call. The same admin could then approve their
 * own flag, so one person could originate and authorise a payout against a transfer no provider
 * ever confirmed had failed.
 *
 * ## Why the separation is tested at the STORAGE layer
 *
 * Because that is where it is enforced. A middleware check protects one route; the check inside
 * `approveTransferRefund` — after the row lock — protects the operation, so it still holds for a
 * second route added later or a script calling storage directly. The route's permission gates are
 * asserted separately, from source, since they are middleware composition rather than behaviour.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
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

const { storage } = await import("../storage");

const USER = "user-auth-1";
const ADMIN_A = "admin-alice";
const ADMIN_B = "admin-bob";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(10,2), available_balance_after numeric(10,2),
      type text NOT NULL, direction text, status text NOT NULL, note text,
      created_at timestamp NOT NULL DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0, provider_status text,
      reconciliation_note text, meter_token text, meter_token_at timestamp
    );
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY, user_id text NOT NULL, wallet_id integer NOT NULL,
      amount numeric(10,2) NOT NULL, fee numeric(10,2) NOT NULL DEFAULT 0,
      recipient_bank_code text, recipient_bank_name text,
      recipient_account_number text, recipient_account_name text, narration text,
      status text NOT NULL DEFAULT 'pending',
      gateway_reference text, public_reference text,
      refund_transaction_id integer, refund_status text, refund_reason text,
      refund_requested_by varchar, refund_requested_at timestamp,
      refund_actioned_by varchar, refund_actioned_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX uniq_transfer_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'XFER-REFUND-%';
    CREATE UNIQUE INDEX bank_transfers_refund_txn_key
      ON bank_transfers (refund_transaction_id)
      WHERE refund_transaction_id IS NOT NULL;
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM transactions; DELETE FROM bank_transfers; DELETE FROM wallets;");
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE bank_transfers_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
});

afterAll(async () => {
  await client.close();
});

/** A wallet with a PENDING transfer on it, ready to be flagged. */
async function seedPendingTransfer(amount = "1000.00", fee = "50.00") {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, '0.00') RETURNING id`,
    [USER],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number, status)
     VALUES ($1, $2, $3, $4, 'ADA OKAFOR', '0123456789', 'pending') RETURNING id`,
    [USER, walletId, amount, fee],
  );
  return { walletId, transferId: t.rows[0]!.id };
}

const balanceOf = async (walletId: number) =>
  (await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]))
    .rows[0]!.balance;

const creditCount = async (transferId: number) =>
  Number(
    (
      await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM transactions WHERE gateway_transaction_reference = $1`,
        [`XFER-REFUND-${transferId}`],
      )
    ).rows[0]!.n,
  );

// ════════════════════════════════════════════════════════════════════════════
// 1. THE REQUESTER IS RECORDED AT ALL
// ════════════════════════════════════════════════════════════════════════════

describe("who asked for the refund is recorded", () => {
  it("records the admin who flagged it", async () => {
    const { transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "admin forced", ADMIN_A);

    const r = await client.query<{ refund_requested_by: string; refund_requested_at: string }>(
      `SELECT refund_requested_by, refund_requested_at FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    expect(r.rows[0]!.refund_requested_by).toBe(ADMIN_A);
    expect(r.rows[0]!.refund_requested_at).toBeTruthy();
  });

  it("records NULL for a system-initiated flag, which is a fact not a gap", async () => {
    /*
     * The reconciler cron, the transfer route on a confirmed provider failure, and 9PSB reversal
     * webhooks all flag with no human involved. NULL is the honest record, and it is what makes
     * those approvable by any authorised admin.
     */
    const { transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "provider reported FAILED");

    const r = await client.query<{ refund_requested_by: string | null }>(
      `SELECT refund_requested_by FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    expect(r.rows[0]!.refund_requested_by).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. SELF-APPROVAL IS REFUSED
// ════════════════════════════════════════════════════════════════════════════

describe("an admin cannot approve the refund they requested", () => {
  it("refuses, and moves no money", async () => {
    const { walletId, transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "admin forced", ADMIN_A);

    await expect(storage.approveTransferRefund(transferId, ADMIN_A)).rejects.toThrow(
      "REFUND_SELF_APPROVAL",
    );

    // Nothing moved, and the request is still open for somebody else.
    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await creditCount(transferId)).toBe(0);
    const r = await client.query<{ refund_status: string; refund_actioned_by: string | null }>(
      `SELECT refund_status, refund_actioned_by FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    expect(r.rows[0]!.refund_status).toBe("REQUESTED");
    expect(r.rows[0]!.refund_actioned_by).toBeNull();
  });

  it("is a DIFFERENT answer from 'not awaiting approval'", async () => {
    /*
     * The distinction the route turns into 403 vs 409. Conflating them would report a refused
     * self-approval as "already actioned" — wrong, and unfalsifiable from outside.
     */
    const { transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "admin forced", ADMIN_A);

    // Self-approval THROWS.
    await expect(storage.approveTransferRefund(transferId, ADMIN_A)).rejects.toThrow(
      "REFUND_SELF_APPROVAL",
    );

    // A transfer that was never flagged returns null instead.
    const other = await seedPendingTransfer();
    expect(await storage.approveTransferRefund(other.transferId, ADMIN_A)).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. A SEPARATE APPROVER SUCCEEDS
// ════════════════════════════════════════════════════════════════════════════

describe("a second admin can approve it", () => {
  it("credits amount plus fee and records both parties", async () => {
    const { walletId, transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "admin forced", ADMIN_A);

    expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toEqual({ refunded: 1050 });

    expect(await balanceOf(walletId)).toBe("1050.00");
    expect(await creditCount(transferId)).toBe(1);

    const r = await client.query<{
      refund_status: string;
      refund_requested_by: string;
      refund_actioned_by: string;
    }>(
      `SELECT refund_status, refund_requested_by, refund_actioned_by
         FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    // Both halves of the four-eyes record survive on the row, and they differ.
    expect(r.rows[0]!.refund_status).toBe("REFUNDED");
    expect(r.rows[0]!.refund_requested_by).toBe(ADMIN_A);
    expect(r.rows[0]!.refund_actioned_by).toBe(ADMIN_B);
    expect(r.rows[0]!.refund_requested_by).not.toBe(r.rows[0]!.refund_actioned_by);
  });

  it("lets any authorised admin approve a SYSTEM-initiated refund", async () => {
    /*
     * The case that must NOT be blocked. If a null requester counted as a self-approval match,
     * every automatically-detected failed transfer would be unapprovable and customers would never
     * be refunded — a safety control causing the harm it exists to prevent.
     */
    const { walletId, transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "provider reported FAILED");

    expect(await storage.approveTransferRefund(transferId, ADMIN_A)).toEqual({ refunded: 1050 });
    expect(await balanceOf(walletId)).toBe("1050.00");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. CONCURRENCY AND IDEMPOTENCY, WITH SEPARATION IN PLACE
// ════════════════════════════════════════════════════════════════════════════

describe("separation does not weaken the exactly-once guarantee", () => {
  it("two different approvers racing produce ONE credit", async () => {
    /*
     * PGlite is a single backend, so these are serialised by the connection rather than contending
     * for a row lock in separate sessions — stated plainly because the harness cannot prove
     * multi-backend contention. What it does prove: two approvals for one transfer yield one
     * credit, one balance movement, and the loser gets a refusal rather than a second payout.
     */
    const { walletId, transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "provider reported FAILED");

    const results = await Promise.allSettled([
      storage.approveTransferRefund(transferId, ADMIN_A),
      storage.approveTransferRefund(transferId, ADMIN_B),
    ]);

    const credited = results.filter(
      (r) => r.status === "fulfilled" && r.value && (r.value as any).refunded === 1050,
    );
    expect(credited).toHaveLength(1);
    expect(await creditCount(transferId)).toBe(1);
    expect(await balanceOf(walletId)).toBe("1050.00");
  });

  it("a repeated approval by the SAME separate admin credits only once", async () => {
    const { walletId, transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "admin forced", ADMIN_A);

    expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toEqual({ refunded: 1050 });
    // Second press of the same button.
    expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toBeNull();

    expect(await creditCount(transferId)).toBe(1);
    expect(await balanceOf(walletId)).toBe("1050.00");
  });

  it("the separation check cannot be bypassed by re-arming refund_status", async () => {
    /*
     * The P1 index and the P3 separation are independent guarantees, and both must hold when the
     * application state is tampered with. Here the status is forced back to REQUESTED behind the
     * code's back and the REQUESTER tries again: the separation check refuses BEFORE the index is
     * even reached, so the outcome is a refusal rather than a rolled-back duplicate.
     */
    const { walletId, transferId } = await seedPendingTransfer();
    await storage.flagTransferForRefund(transferId, "admin forced", ADMIN_A);
    await storage.approveTransferRefund(transferId, ADMIN_B);

    await client.exec(
      `UPDATE bank_transfers SET refund_status = 'REQUESTED', refund_transaction_id = NULL WHERE id = ${transferId}`,
    );

    await expect(storage.approveTransferRefund(transferId, ADMIN_A)).rejects.toThrow(
      "REFUND_SELF_APPROVAL",
    );
    // And a separate admin is still stopped — by the index this time, not the separation rule.
    expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toBeNull();

    expect(await creditCount(transferId)).toBe(1);
    expect(await balanceOf(walletId)).toBe("1050.00");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. THE ROUTE GATES — permission denial, and the 403/409 split
// ════════════════════════════════════════════════════════════════════════════

const routesSource = async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  return readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");
};

/** One route's registration line. */
async function registrationOf(method: string, path: string): Promise<string> {
  const src = await routesSource();
  const at = src.indexOf(`app.${method}("${path}"`);
  expect(at, `${method.toUpperCase()} ${path} is not registered`).toBeGreaterThan(-1);
  return src.slice(at, src.indexOf("\n", at));
}

describe("the refund routes require the refund permissions", () => {
  it("approving requires refunds.approve, ADDITIVELY beside the role gate", async () => {
    /*
     * Additive on purpose. `requirePermission` is built on `requireAdminRole`, and replacing the
     * role gate with it would widen who can reach the route if the permission table ever grants
     * `refunds.approve` to a role that should not be moving money. Both must pass.
     */
    const line = await registrationOf("post", "/api/admin/transfers/:id/approve-refund");
    expect(line).toContain("isFinanceAdminMiddleware");
    expect(line).toContain('requirePermission("refunds.approve")');
  });

  it("rejecting requires refunds.approve too", async () => {
    /*
     * Rejecting moves no money, but it CLOSES a customer's refund claim, so it is an authorisation
     * decision and gets the same gate.
     *
     * It deliberately does NOT get the approver ≠ requester rule: self-rejecting a refund you
     * raised grants no capability you did not already have — you could simply not have raised it —
     * whereas self-APPROVING authorises a payout. Applying separation there would block an admin
     * from withdrawing their own mistaken flag, which is a worse outcome than the risk it removes.
     */
    const line = await registrationOf("post", "/api/admin/transfers/:id/reject-refund");
    expect(line).toContain("isFinanceAdminMiddleware");
    expect(line).toContain('requirePermission("refunds.approve")');
  });

  it("listing pending refunds requires only refunds.read, not approve", async () => {
    // Investigating and authorising are different jobs; the permission table already separates them.
    const line = await registrationOf("get", "/api/admin/refunds/pending");
    expect(line).toContain('requirePermission("refunds.read")');
    expect(line).not.toContain("refunds.approve");
  });

  it("the requery route records the admin who forced the flag", async () => {
    /*
     * The dangerous path: `{ forceReverse: true }` flags a refund for a transfer the provider has
     * no record of. If the requester were not recorded here, the request would read as
     * system-initiated and the same admin could approve it.
     */
    const src = await routesSource();
    const at = src.indexOf('app.post("/api/admin/transfers/:id/requery"');
    const body = src.slice(at, src.indexOf('app.get("/api/admin/refunds/pending"', at));
    /*
     * Matched to the closing `);`, NOT with `\([^)]*\)`. The reason strings themselves contain
     * parentheses — "(confirmed by admin requery)." — so a first-close-paren pattern truncated the
     * match before the argument it was checking for, and reported a correct call site as missing
     * the requester. The `);` sequence appears only at the end of the call.
     */
    const flags = [...body.matchAll(/flagTransferForRefund\([\s\S]*?\);/g)].map((m) => m[0]);
    expect(flags.length, "expected three flag sites in the requery route").toBe(3);
    for (const call of flags) {
      expect(call, `a flag site omits the requesting admin: ${call}`).toContain("requestingAdminId");
    }
  });
});

describe("a refused self-approval is 403, not 500 and not 409", () => {
  it("is mapped explicitly before the generic error handler", async () => {
    /*
     * Without this the sentinel reaches `internalError`, which answers 500 and logs an exception —
     * so a control working exactly as designed would page somebody and tell the operator
     * "something went wrong" instead of "you need a second approver".
     */
    const src = await routesSource();
    const at = src.indexOf('app.post("/api/admin/transfers/:id/approve-refund"');
    const handler = src.slice(at, src.indexOf("\n  });", at));
    const selfAt = handler.indexOf('e?.message === "REFUND_SELF_APPROVAL"');
    const genericAt = handler.indexOf("internalError(res, e");
    expect(selfAt, "the self-approval refusal is not mapped").toBeGreaterThan(-1);
    expect(selfAt, "it must be handled BEFORE the generic 500").toBeLessThan(genericAt);
    expect(handler).toMatch(/status\(403\)/);
    // And "not awaiting approval" keeps its own, different status.
    expect(handler).toMatch(/status\(409\)/);
  });
});
