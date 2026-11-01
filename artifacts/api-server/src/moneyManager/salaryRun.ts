import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { transactionOrigins, transactions, vaultSavings, wallets } from "@workspace/db";

import { db } from "../db.js";
import { securityRestrictionTx } from "../security/restriction.js";
import { runningBalance } from "../money.js";
import { SETTLED_TRANSACTION_STATUS_LIST } from "../fin/categorise.js";
import { ensureMoneyManagerSchema } from "./schema.js";
import { getSalaryPlan, walletFor } from "./store.js";
import { pickSalaryCredit, planSplits, type IncomingCredit } from "./salary.js";

/**
 * Recognising salaries as they arrive and splitting them.
 *
 * ## Money movement
 *
 * The only money this moves is from the customer's wallet into the customer's own Vault, written
 * exactly the way Auto Fund writes it (vault/autoFund.ts): a conditional wallet debit, a
 * `vault_deposit` transaction that the ledger trigger journals, and the Vault's saved amount, all in
 * one database transaction. Nothing ever leaves the customer's own accounts.
 *
 * It happens only when the customer turned automatic splitting on with their PIN (the plan's
 * `authorised_at`), or confirmed one salary by hand with their PIN.
 *
 * ## Running twice
 *
 * Each split is claimed by inserting its (event, rule) row first; the unique key means a second run
 * finds the row and does nothing. A split that could not be made (not enough money, Vault closed)
 * can be claimed again on a later try; a split that moved money never can. The claim, the debit and
 * the deposit commit together or not at all.
 */

/** Transaction types that bring money into the wallet from outside (see fin/categorise.ts). */
export const INCOME_TYPES = ["transfer_in", "funding", "topup", "credit"] as const;

/** How far back a sweep looks for a salary it has not seen yet. */
const LOOKBACK_DAYS = 4;
/** One salary per pay cycle: no second detection within this many days of the last. */
const MIN_DAYS_BETWEEN_SALARIES = 20;

export interface DetectionOutcome {
  plansChecked: number;
  detected: number;
}

export async function detectSalaries(now: Date = new Date()): Promise<DetectionOutcome> {
  await ensureMoneyManagerSchema();
  const plans = await db.execute(sql`
    SELECT p.user_id FROM mm_salary_plans p
    WHERE NOT EXISTS (
      SELECT 1 FROM mm_salary_events e
      WHERE e.user_id = p.user_id
        AND e.received_at > ${new Date(now.getTime() - MIN_DAYS_BETWEEN_SALARIES * 86_400_000).toISOString()}
    )
    LIMIT 1000
  `);

  let detected = 0;
  const userIds = (plans.rows as any[]).map((r) => String(r.user_id));
  for (const userId of userIds) {
    try {
      if (await detectForUser(userId, now)) detected += 1;
    } catch (e: any) {
      console.error(`[MoneyManager] salary detection failed for a customer: ${e?.message ?? e}`);
    }
  }
  return { plansChecked: userIds.length, detected };
}

export async function recentCredits(walletId: number, since: Date): Promise<IncomingCredit[]> {
  const rows = await db
    .select({
      id: transactions.id,
      amount: transactions.amount,
      createdAt: transactions.createdAt,
      payerName: transactionOrigins.peerName,
    })
    .from(transactions)
    .leftJoin(transactionOrigins, eq(transactionOrigins.transactionId, transactions.id))
    .where(
      and(
        eq(transactions.toWalletId, walletId),
        inArray(transactions.type, [...INCOME_TYPES]),
        inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST),
        gte(transactions.createdAt, since),
      ),
    )
    .limit(500);
  return rows.map((r) => ({
    transactionId: r.id,
    amount: Number(r.amount) || 0,
    receivedAt: r.createdAt instanceof Date ? r.createdAt : new Date(String(r.createdAt)),
    payerName: r.payerName ?? null,
  }));
}

/** Returns the new event id when a salary was recognised. */
export async function detectForUser(userId: string, now: Date): Promise<number | null> {
  const plan = await getSalaryPlan(userId);
  const wallet = await walletFor(userId);
  if (!plan || !wallet) return null;

  const credits = await recentCredits(wallet.id, new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000));
  const salary = pickSalaryCredit(plan, credits);
  if (!salary) return null;

  const inserted = await db.execute(sql`
    INSERT INTO mm_salary_events (user_id, transaction_id, amount, payer_name, received_at)
    VALUES (${userId}, ${salary.transactionId}, ${salary.amount.toFixed(2)}, ${salary.payerName}, ${salary.receivedAt.toISOString()})
    ON CONFLICT (transaction_id) DO NOTHING
    RETURNING id
  `);
  const row = (inserted.rows as any[])[0];
  return row ? Number(row.id) : null;
}

export type SplitStatus = "moved" | "set_aside" | "insufficient" | "vault_unavailable" | "failed";

export interface AllocationResult {
  eventId: number;
  userId: string;
  status: "allocated" | "partial" | "failed" | "not_authorised" | "already_done";
  amount: number;
  splits: Array<{ label: string; destination: string; amount: number; status: SplitStatus }>;
}

export function salaryReference(eventId: number, ruleId: number): string {
  return `mm-salary:${eventId}:${ruleId}`;
}

/**
 * Split one recognised salary. `confirmedByCustomer` is true only when the customer confirmed this
 * salary with their PIN just now; otherwise the plan's standing authorisation is required.
 */
export async function allocateSalaryEvent(
  eventId: number,
  opts: { confirmedByCustomer: boolean; userId?: string },
): Promise<AllocationResult | null> {
  await ensureMoneyManagerSchema();
  const found = await db.execute(sql`
    SELECT id, user_id, amount, status FROM mm_salary_events WHERE id = ${eventId}
  `);
  const event = (found.rows as any[])[0];
  if (!event || (opts.userId && String(event.user_id) !== opts.userId)) return null;

  const userId = String(event.user_id);
  const amount = Number(event.amount) || 0;
  const base = { eventId, userId, amount, splits: [] as AllocationResult["splits"] };

  // A partly or wholly failed split can be tried again, but only by the customer, with their PIN.
  const retryable = opts.confirmedByCustomer ? ["detected", "not_authorised", "partial", "failed"] : ["detected", "not_authorised"];
  if (!retryable.includes(String(event.status))) {
    return { ...base, status: "already_done" };
  }

  const plan = await getSalaryPlan(userId);
  const authorised = opts.confirmedByCustomer || Boolean(plan?.autoAllocate && plan?.authorisedAt);
  if (!plan || !authorised) {
    await setEventStatus(eventId, "not_authorised", "Waiting for you to confirm the split.");
    return { ...base, status: "not_authorised" };
  }

  const wallet = await walletFor(userId);
  if (!wallet) return { ...base, status: "failed" };

  const { splits } = planSplits(amount, plan.rules);
  const results: AllocationResult["splits"] = [];
  for (const split of splits) {
    if (split.amount <= 0) continue;
    const status = await carryOutSplit({
      eventId,
      userId,
      walletId: wallet.id,
      ruleId: split.ruleId,
      label: split.label,
      destination: split.destination,
      vaultId: split.vaultId,
      amount: split.amount,
    });
    results.push({ label: split.label, destination: split.destination, amount: split.amount, status });
  }

  const ok = results.filter((r) => r.status === "moved" || r.status === "set_aside").length;
  const final = results.length === 0 || ok === results.length ? "allocated" : ok === 0 ? "failed" : "partial";
  await setEventStatus(eventId, final, null);
  return { ...base, status: final, splits: results };
}

async function setEventStatus(eventId: number, status: string, note: string | null): Promise<void> {
  await db.execute(sql`
    UPDATE mm_salary_events SET status = ${status}, note = ${note}, processed_at = now() WHERE id = ${eventId}
  `);
}

async function carryOutSplit(s: {
  eventId: number;
  userId: string;
  walletId: number;
  ruleId: number;
  label: string;
  destination: "vault" | "set_aside";
  vaultId: number | null;
  amount: number;
}): Promise<SplitStatus> {
  const amountText = s.amount.toFixed(2);
  try {
    return await db.transaction(async (tx) => {
      const claim = await tx.execute(sql`
        INSERT INTO mm_salary_allocations (event_id, rule_id, label, destination, vault_id, amount, status)
        VALUES (${s.eventId}, ${s.ruleId}, ${s.label}, ${s.destination}, ${s.vaultId}, ${amountText}, 'failed')
        ON CONFLICT (event_id, rule_id) DO UPDATE SET status = 'failed'
          WHERE mm_salary_allocations.status IN ('insufficient', 'vault_unavailable', 'failed')
        RETURNING id
      `);
      const claimId = (claim.rows as any[])[0]?.id;
      if (!claimId) {
        const existing = await tx.execute(sql`
          SELECT status FROM mm_salary_allocations WHERE event_id = ${s.eventId} AND rule_id = ${s.ruleId}
        `);
        return String((existing.rows as any[])[0]?.status ?? "failed") as SplitStatus;
      }
      const record = async (status: SplitStatus, transactionId: number | null = null) => {
        await tx.execute(sql`
          UPDATE mm_salary_allocations SET status = ${status}, transaction_id = ${transactionId} WHERE id = ${claimId}
        `);
        return status;
      };

      if (s.destination === "set_aside") return record("set_aside");

      const [vault] = await tx
        .select()
        .from(vaultSavings)
        .where(and(eq(vaultSavings.id, s.vaultId ?? -1), eq(vaultSavings.userId, s.userId), eq(vaultSavings.isBroken, false)))
        .for("update");
      if (!vault) return record("vault_unavailable");

      // Security restriction (src/security/): no automatic money movement while it is set. "failed"
      // is retryable, so the split can be re-run after recovery.
      if (await securityRestrictionTx(tx, { userId: s.userId })) return record("failed");

      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${s.walletId} FOR UPDATE`);
      const debited = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${amountText}::numeric` })
        .where(and(eq(wallets.id, s.walletId), sql`${wallets.balance} >= ${amountText}::numeric`))
        .returning();
      if (!debited.length) return record("insufficient");

      const [row] = await tx
        .insert(transactions)
        .values({
          fromWalletId: s.walletId,
          toWalletId: null,
          amount: amountText,
          type: "vault_deposit",
          status: "completed",
          note: `Deposit to vault: ${vault.name}`,
          gatewayTransactionReference: salaryReference(s.eventId, s.ruleId),
          ...runningBalance(debited[0]!.balance, amountText, "DEBIT"),
        })
        .returning({ id: transactions.id });

      const [credited] = await tx
        .update(vaultSavings)
        .set({ savedAmount: sql`${vaultSavings.savedAmount} + ${amountText}::numeric` })
        .where(eq(vaultSavings.id, vault.id))
        .returning();
      if (credited && Number(credited.savedAmount) >= Number(credited.targetAmount) && !credited.isCompleted) {
        await tx.update(vaultSavings).set({ isCompleted: true }).where(eq(vaultSavings.id, vault.id));
      }
      return record("moved", row!.id);
    });
  } catch (e: any) {
    console.error(`[MoneyManager] salary split ${s.eventId}/${s.ruleId} failed: ${e?.message ?? e}`);
    return "failed";
  }
}

/** Salaries recognised but not yet split, for the sweep to process. */
export async function pendingSalaryEvents(limit = 200): Promise<number[]> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`
    SELECT id FROM mm_salary_events WHERE status = 'detected' ORDER BY received_at LIMIT ${limit}
  `);
  return (r.rows as any[]).map((x) => Number(x.id));
}

/**
 * How much the salary plan keeps aside in the current pay cycle: the set-aside splits of the most
 * recent salary, while it is less than a month old.
 */
export async function setAsideThisCycle(userId: string, now: Date): Promise<number> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`
    SELECT COALESCE(SUM(a.amount), 0) AS total
    FROM mm_salary_allocations a JOIN mm_salary_events e ON e.id = a.event_id
    WHERE e.user_id = ${userId} AND a.status = 'set_aside'
      AND e.id = (SELECT id FROM mm_salary_events WHERE user_id = ${userId} ORDER BY received_at DESC LIMIT 1)
      AND e.received_at > ${new Date(now.getTime() - 31 * 86_400_000).toISOString()}
  `);
  return Number((r.rows as any[])[0]?.total) || 0;
}
