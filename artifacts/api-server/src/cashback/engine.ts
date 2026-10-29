/**
 * The cashback engine.
 *
 * Airtime and data used to be sold at a discount: the customer paid less up front. They now pay
 * the full price, and once the purchase is confirmed delivered they earn cashback at the SAME
 * percentage the admin already configures (the per-network airtime rates and per-plan data
 * amounts in `biller_instant_discounts`, with `airtime_commission_percent` /
 * `data_commission_percent` as the fallback). There is no second settings page.
 *
 * Rules, all enforced here on the server:
 *
 *   1. The amount is computed from the configuration in force at the moment of purchase and
 *      written to `cashback_quotes` with the purchase. Nothing the app sends can change it, and
 *      a later percentage change cannot change what an earlier purchase earns.
 *   2. A percentage above CASHBACK_MAX_PERCENT is refused at save time and, defensively, earns
 *      nothing at purchase time. Each reward is capped by `cashback_max_per_txn_ngn`, and the
 *      total ever awarded by `cashback_budget_ngn` (0 = no budget cap).
 *   3. Cashback is credited only after the purchase row is `completed` (provider confirmed) and
 *      has not been refunded. UNIQUE (source_transaction_id, kind) makes every credit, spend,
 *      restore and reversal happen at most once, whatever retries or reconcilers do.
 *   4. Cashback lives in `cashback_accounts`, never in `wallets.balance`, so it cannot be
 *      transferred, withdrawn or put on a card. It can only pay for airtime or data.
 *   5. Only the part of a purchase paid from the wallet earns cashback. Spending ₦100 of
 *      cashback on airtime earns nothing, so there is no reward loop.
 *   6. A refunded purchase gives back the cashback it spent (RESTORE) and takes back any
 *      cashback it earned (REVERSAL, never below zero).
 *
 * Ledger: the wallet legs of a cashback spend or restore are ordinary `transactions` rows
 * (`cashback_redemption` / `cashback_restore`), journaled against `liability:cashback` by the
 * posting trigger. Earning and reversing are platform pairs between `expense:cashback` and
 * `liability:cashback`, keyed on a deterministic ref so a retry cannot post twice.
 */
import { sql } from "drizzle-orm";
import { db } from "../db";
import { koboToNumber, toKobo } from "../money";
import {
  getDiscountRules,
  quoteDataPurchase,
  quoteDiscount,
  type DiscountRules,
} from "../billerDiscounts";
import { getControlNumber } from "../controls";
import { postPlatformPair } from "../ledgerPost";

export type CashbackKind = "airtime" | "data";

import { CASHBACK_MAX_FLAT_NGN, CASHBACK_MAX_PERCENT } from "./limits";
export { CASHBACK_MAX_FLAT_NGN, CASHBACK_MAX_PERCENT } from "./limits";

type Exec = { execute: (q: any) => Promise<any> };

function rowsOf<T = any>(result: any): T[] {
  return (result?.rows ?? result ?? []) as T[];
}

/**
 * True once the cashback tables exist. `to_regclass` returns NULL rather than raising, so this
 * can run inside a caller's transaction (a refund) without poisoning it before the migration.
 */
async function cashbackTablesReady(exec: Exec): Promise<boolean> {
  const r = rowsOf<{ ok: string | null }>(await exec.execute(sql`SELECT to_regclass('cashback_quotes')::text AS ok`));
  return !!r[0]?.ok;
}

/* ── Calculation (pure) ───────────────────────────────────────────────────── */

export interface CashbackInput {
  kind: CashbackKind;
  /** The full price the customer pays. */
  price: number;
  /** How much of that price is paid with cashback. Earns nothing. */
  applied?: number;
  network: string;
  planId?: string | null;
  rules: DiscountRules;
  airtimeFallbackPercent: number;
  dataFallbackPercent: number;
  maxPerTransactionNgn: number;
}

export interface CashbackQuote {
  /** The configured rate, when the rule is a percentage. */
  percent: number | null;
  /** The part of the price that earns cashback (price − applied). */
  base: number;
  /** The reward, in naira, to the kobo. */
  amount: number;
  /** Which configuration produced it, for the audit trail. */
  source: string;
  /** Set when the configured rule was out of range and therefore earned nothing. */
  refused?: string;
}

export function computeCashback(input: CashbackInput): CashbackQuote {
  const priceKobo = toKobo(input.price);
  const appliedKobo = Math.min(Math.max(0, toKobo(input.applied ?? 0)), priceKobo);
  const baseKobo = priceKobo - appliedKobo;
  const base = koboToNumber(baseKobo);
  if (priceKobo <= 0 || baseKobo <= 0) return { percent: null, base, amount: 0, source: "none" };

  // The configured reward on the FULL price, exactly as the discount was computed before.
  let fullKobo = 0;
  let percent: number | null = null;
  let source = "none";
  if (input.kind === "airtime") {
    const perNetwork = quoteDiscount({ kind: "airtime", faceValue: input.price, biller: input.network, rules: input.rules });
    const q = perNetwork.discount > 0
      ? perNetwork
      : quoteDiscount({
          kind: "airtime",
          faceValue: input.price,
          biller: input.network,
          rules: { airtime: { [input.network]: input.airtimeFallbackPercent } },
        });
    percent = q.percent;
    fullKobo = toKobo(q.discount);
    source = perNetwork.discount > 0 ? `airtime:${input.network}` : "airtime_commission_percent";
  } else {
    const q = quoteDataPurchase({
      faceValue: input.price,
      network: input.network,
      planId: input.planId,
      dataCommissionPercent: input.dataFallbackPercent,
      rules: input.rules,
    });
    percent = q.percent;
    fullKobo = toKobo(q.discount);
    source = q.percent === null ? `data:${input.network}:${input.planId ?? ""}` : "data_commission_percent";
  }

  if (percent !== null && (percent < 0 || percent > CASHBACK_MAX_PERCENT)) {
    return { percent, base, amount: 0, source, refused: `rate ${percent}% is outside 0–${CASHBACK_MAX_PERCENT}%` };
  }
  if (percent === null && fullKobo > toKobo(CASHBACK_MAX_FLAT_NGN)) {
    return { percent, base, amount: 0, source, refused: `flat amount above ₦${CASHBACK_MAX_FLAT_NGN}` };
  }

  // Only the wallet-funded share earns: scale down, rounding DOWN to the kobo.
  let amountKobo = Math.floor((fullKobo * baseKobo) / priceKobo);
  const capKobo = Math.max(0, toKobo(Math.max(0, input.maxPerTransactionNgn)));
  if (input.maxPerTransactionNgn > 0 && amountKobo > capKobo) amountKobo = capKobo;
  if (amountKobo > baseKobo) amountKobo = baseKobo;
  if (amountKobo < 0) amountKobo = 0;
  return { percent, base, amount: koboToNumber(amountKobo), source };
}

/** Every out-of-range value in the admin's rule table. The same check the save route runs. */
export { discountRuleProblems as cashbackRuleProblems } from "../billerDiscounts";

/* ── Configuration ───────────────────────────────────────────────────────── */

export async function loadCashbackConfig() {
  const [rules, airtimeFallbackPercent, dataFallbackPercent, maxPerTransactionNgn] = await Promise.all([
    getDiscountRules(),
    getControlNumber("airtime_commission_percent"),
    getControlNumber("data_commission_percent"),
    getControlNumber("cashback_max_per_txn_ngn"),
  ]);
  return { rules, airtimeFallbackPercent, dataFallbackPercent, maxPerTransactionNgn };
}

export async function quoteCashback(input: {
  kind: CashbackKind;
  price: number;
  applied?: number;
  network: string;
  planId?: string | null;
}): Promise<CashbackQuote> {
  const config = await loadCashbackConfig();
  return computeCashback({ ...input, ...config });
}

/* ── Balance ─────────────────────────────────────────────────────────────── */

export async function cashbackBalance(userId: string, exec: Exec = db): Promise<number> {
  const r = rowsOf<{ balance: string }>(
    await exec.execute(sql`SELECT balance FROM cashback_accounts WHERE user_id = ${userId}`),
  );
  return r[0] ? Number(r[0].balance) : 0;
}

/** Lock the customer's cashback row (creating it at zero), and return its balance in kobo. */
async function lockAccount(tx: Exec, userId: string): Promise<number> {
  await tx.execute(sql`INSERT INTO cashback_accounts (user_id) VALUES (${userId}) ON CONFLICT (user_id) DO NOTHING`);
  const r = rowsOf<{ balance: string }>(
    await tx.execute(sql`SELECT balance FROM cashback_accounts WHERE user_id = ${userId} FOR UPDATE`),
  );
  return toKobo(r[0]?.balance ?? "0");
}

async function setAccount(tx: Exec, userId: string, balanceKobo: number): Promise<void> {
  if (balanceKobo < 0) throw new Error("CASHBACK_NEGATIVE_BALANCE");
  await tx.execute(sql`
    UPDATE cashback_accounts SET balance = ${koboToNumber(balanceKobo).toFixed(2)}::numeric, updated_at = now()
     WHERE user_id = ${userId}`);
}

/** Append one entry; false when that movement already happened for this purchase. */
async function appendEntry(
  tx: Exec,
  e: { userId: string; kind: string; amountKobo: number; sourceTransactionId: number; balanceAfterKobo: number; percent?: number | null; note: string; actor?: string },
): Promise<boolean> {
  const r = rowsOf(
    await tx.execute(sql`
      INSERT INTO cashback_entries (user_id, kind, amount, source_transaction_id, balance_after, percent, note, actor)
      VALUES (${e.userId}, ${e.kind}, ${koboToNumber(e.amountKobo).toFixed(2)}::numeric, ${e.sourceTransactionId},
              ${koboToNumber(e.balanceAfterKobo).toFixed(2)}::numeric, ${e.percent ?? null}, ${e.note.slice(0, 300)},
              ${e.actor ?? "system"})
      ON CONFLICT ON CONSTRAINT cashback_entries_once DO NOTHING
      RETURNING id`),
  );
  return r.length > 0;
}

/* ── Purchase: charge the full price, optionally spending cashback first ── */

export interface WalletOps {
  debitWallet: (walletId: number, amount: number, note: string, type: string, opts: any) => Promise<{ wallet: any; transaction: any }>;
  creditWallet: (walletId: number, amount: number, note: string, type: string, opts: any) => Promise<{ wallet: any; transaction: any }>;
}

export interface ChargeResult {
  transaction: any;
  wallet: any;
  applied: number;
  quote: CashbackQuote;
}

/**
 * Debit the FULL price for an airtime or data purchase and record its cashback quote, in one
 * database transaction. With `useCashback`, up to the price is taken from the cashback balance
 * first: it is moved into the wallet (`cashback_redemption`) and the full price is debited, so
 * the wallet nets out the part cashback paid and the ledger shows both legs.
 */
export async function chargeBillPurchase(
  ops: WalletOps,
  input: {
    userId: string;
    walletId: number;
    kind: CashbackKind;
    price: number;
    network: string;
    planId?: string | null;
    note: string;
    useCashback?: boolean;
  },
): Promise<ChargeResult> {
  const priceKobo = toKobo(input.price);
  if (!(priceKobo > 0)) throw new Error("Debit amount must be greater than zero");
  const config = await loadCashbackConfig();

  return db.transaction(async (tx: any) => {
    // Before the migration has run, purchases still go through at full price, without cashback.
    const ready = await cashbackTablesReady(tx);
    let appliedKobo = 0;
    let cashbackAfterKobo = 0;
    if (input.useCashback && ready) {
      const balanceKobo = await lockAccount(tx, input.userId);
      appliedKobo = Math.min(balanceKobo, priceKobo);
      cashbackAfterKobo = balanceKobo - appliedKobo;
      if (appliedKobo > 0) {
        await setAccount(tx, input.userId, cashbackAfterKobo);
        await ops.creditWallet(input.walletId, koboToNumber(appliedKobo), `Cashback used for ${input.kind}`, "cashback_redemption", { tx });
      }
    }

    const { transaction, wallet } = await ops.debitWallet(input.walletId, input.price, input.note, input.kind, {
      tx,
      enforceLimitsForUserId: input.userId,
    });

    const applied = koboToNumber(appliedKobo);
    const quote = computeCashback({ ...config, kind: input.kind, price: input.price, applied, network: input.network, planId: input.planId });
    if (!ready) {
      console.error(`[Cashback] tables missing; tx ${transaction.id} charged full price with no cashback`);
      return { transaction, wallet, applied: 0, quote: { ...quote, amount: 0 } };
    }
    await tx.execute(sql`
      INSERT INTO cashback_quotes (transaction_id, user_id, wallet_id, kind, price, applied, base, percent, quote_amount, rule_source)
      VALUES (${transaction.id}, ${input.userId}, ${input.walletId}, ${input.kind}, ${input.price.toFixed(2)}::numeric,
              ${applied.toFixed(2)}::numeric, ${quote.base.toFixed(2)}::numeric, ${quote.percent},
              ${quote.amount.toFixed(2)}::numeric, ${quote.refused ? `${quote.source} (refused: ${quote.refused})` : quote.source})`);

    if (appliedKobo > 0) {
      await appendEntry(tx, {
        userId: input.userId,
        kind: "REDEEM",
        amountKobo: appliedKobo,
        sourceTransactionId: transaction.id,
        balanceAfterKobo: cashbackAfterKobo,
        note: `Spent on ${input.kind} #${transaction.id}`,
      });
    }
    if (quote.refused) {
      console.warn(`[Cashback] tx ${transaction.id}: configured rule refused (${quote.refused}); no cashback will be awarded`);
    }
    return { transaction, wallet, applied, quote };
  });
}

/* ── Award: only after the purchase is confirmed ───────────────────────── */

export type AwardOutcome =
  | { awarded: true; amount: number; balance: number }
  | { awarded: false; reason: "not_found" | "not_completed" | "no_reward" | "refunded" | "already_awarded" | "budget_exhausted" };

/**
 * Credit a purchase's cashback, once. Safe to call from every place a bill becomes completed
 * and from the sweep: it re-reads the row under a lock and the unique entry makes repeats no-ops.
 */
export async function awardBillCashback(transactionId: number): Promise<AwardOutcome> {
  const outcome: AwardOutcome = await db.transaction(async (tx: any) => {
    const txRow = rowsOf<{ status: string; type: string }>(
      await tx.execute(sql`SELECT status, type FROM transactions WHERE id = ${transactionId} FOR UPDATE`),
    )[0];
    if (!txRow) return { awarded: false, reason: "not_found" } as const;
    if (txRow.status !== "completed") return { awarded: false, reason: "not_completed" } as const;

    const quote = rowsOf<{ user_id: string; quote_amount: string; percent: string | null }>(
      await tx.execute(sql`SELECT user_id, quote_amount, percent FROM cashback_quotes WHERE transaction_id = ${transactionId}`),
    )[0];
    const amountKobo = toKobo(quote?.quote_amount ?? "0");
    if (!quote || amountKobo <= 0) return { awarded: false, reason: "no_reward" } as const;

    const refunded = rowsOf(
      await tx.execute(sql`SELECT 1 FROM transactions WHERE gateway_transaction_reference = ${`REFUND-${transactionId}`} LIMIT 1`),
    );
    if (refunded.length) return { awarded: false, reason: "refunded" } as const;

    const already = rowsOf(
      await tx.execute(sql`SELECT 1 FROM cashback_entries WHERE source_transaction_id = ${transactionId} AND kind = 'EARN'`),
    );
    if (already.length) return { awarded: false, reason: "already_awarded" } as const;

    // Campaign budget, serialised so two awards cannot both fit under the cap.
    const budget = await getControlNumber("cashback_budget_ngn", tx);
    if (budget > 0) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('cashback_budget'))`);
      const spent = rowsOf<{ net: string | null }>(
        await tx.execute(sql`
          SELECT COALESCE(SUM(CASE WHEN kind = 'EARN' THEN amount WHEN kind = 'REVERSAL' THEN -amount ELSE 0 END), 0) AS net
            FROM cashback_entries`),
      )[0];
      if (toKobo(spent?.net ?? "0") + amountKobo > toKobo(budget)) return { awarded: false, reason: "budget_exhausted" } as const;
    }

    const balanceKobo = await lockAccount(tx, quote.user_id);
    const afterKobo = balanceKobo + amountKobo;
    const inserted = await appendEntry(tx, {
      userId: quote.user_id,
      kind: "EARN",
      amountKobo,
      sourceTransactionId: transactionId,
      balanceAfterKobo: afterKobo,
      percent: quote.percent === null ? null : Number(quote.percent),
      note: `Cashback on ${txRow.type} #${transactionId}`,
    });
    if (!inserted) return { awarded: false, reason: "already_awarded" } as const;
    await setAccount(tx, quote.user_id, afterKobo);
    return { awarded: true, amount: koboToNumber(amountKobo), balance: koboToNumber(afterKobo) } as const;
  });

  if (outcome.awarded) {
    void postPlatformPair({
      ref: `cashback:earn:${transactionId}`,
      kind: "cashback_earn",
      debitCode: "expense:cashback",
      creditCode: "liability:cashback",
      amountMinor: toKobo(outcome.amount),
      sourceTable: "cashback_entries",
      sourceId: String(transactionId),
    });
  }
  return outcome;
}

/** Fire-and-forget form for completion paths: never throws into a vend. */
export function awardBillCashbackSafely(transactionId: number): void {
  void awardBillCashback(transactionId)
    .then((o) => {
      if (o.awarded) console.log(`[Cashback] tx ${transactionId}: awarded ₦${o.amount}`);
    })
    .catch((err) => console.error(`[Cashback] award for tx ${transactionId} failed: ${err?.message}`));
}

/* ── Refund: give back cashback spent, take back cashback earned ──────── */

/**
 * Called from `creditWallet` inside the SAME transaction that books a bill refund
 * (`bill_refund`, `REFUND-<id>`), with the wallet row already locked. So the refund, the restore
 * and the reversal commit together or not at all.
 *
 *   RESTORE   the cashback this purchase spent goes back to the cashback balance, and that part
 *             of the refund leaves the wallet again (`cashback_restore`). Otherwise a refund would
 *             turn cashback into withdrawable money.
 *   REVERSAL  any cashback this purchase earned is taken back, never below zero.
 */
export async function cashbackOnBillRefund(
  tx: any,
  input: { transactionId: number; walletId: number },
  ops: Pick<WalletOps, "debitWallet">,
): Promise<{ restored: number; reversed: number }> {
  if (!(await cashbackTablesReady(tx))) return { restored: 0, reversed: 0 };
  const quote = rowsOf<{ user_id: string; applied: string }>(
    await tx.execute(sql`SELECT user_id, applied FROM cashback_quotes WHERE transaction_id = ${input.transactionId}`),
  )[0];
  if (!quote) return { restored: 0, reversed: 0 };

  let restoredKobo = 0;
  let reversedKobo = 0;
  let balanceKobo = await lockAccount(tx, quote.user_id);

  const appliedKobo = toKobo(quote.applied);
  if (appliedKobo > 0) {
    const inserted = await appendEntry(tx, {
      userId: quote.user_id,
      kind: "RESTORE",
      amountKobo: appliedKobo,
      sourceTransactionId: input.transactionId,
      balanceAfterKobo: balanceKobo + appliedKobo,
      note: `Purchase #${input.transactionId} refunded; cashback returned`,
    });
    if (inserted) {
      await ops.debitWallet(input.walletId, koboToNumber(appliedKobo), `Cashback returned to your cashback balance (#${input.transactionId})`, "cashback_restore", {
        tx,
        gatewayReference: `CASHBACK-RESTORE-${input.transactionId}`,
      });
      balanceKobo += appliedKobo;
      restoredKobo = appliedKobo;
    }
  }

  const earned = rowsOf<{ amount: string }>(
    await tx.execute(sql`SELECT amount FROM cashback_entries WHERE source_transaction_id = ${input.transactionId} AND kind = 'EARN'`),
  )[0];
  if (earned) {
    const takeKobo = Math.min(balanceKobo, toKobo(earned.amount));
    if (takeKobo > 0) {
      const inserted = await appendEntry(tx, {
        userId: quote.user_id,
        kind: "REVERSAL",
        amountKobo: takeKobo,
        sourceTransactionId: input.transactionId,
        balanceAfterKobo: balanceKobo - takeKobo,
        note: `Purchase #${input.transactionId} refunded; cashback earned on it reversed` +
          (takeKobo < toKobo(earned.amount) ? ` (₦${koboToNumber(toKobo(earned.amount) - takeKobo)} already spent)` : ""),
      });
      if (inserted) {
        balanceKobo -= takeKobo;
        reversedKobo = takeKobo;
      }
    }
  }
  await setAccount(tx, quote.user_id, balanceKobo);

  if (reversedKobo > 0) {
    void postPlatformPair({
      ref: `cashback:reverse:${input.transactionId}`,
      kind: "cashback_reverse",
      debitCode: "liability:cashback",
      creditCode: "expense:cashback",
      amountMinor: reversedKobo,
      sourceTable: "cashback_entries",
      sourceId: String(input.transactionId),
    });
  }
  return { restored: koboToNumber(restoredKobo), reversed: koboToNumber(reversedKobo) };
}

/** Admin reversal of earned cashback (e.g. a disputed purchase). Once per purchase. */
export async function reverseCashbackByAdmin(
  transactionId: number,
  actor: string,
  reason: string,
): Promise<{ reversed: number } | { error: string }> {
  const result: { reversed: number } | { error: string } = await db.transaction(async (tx: any) => {
    const earned = rowsOf<{ user_id: string; amount: string }>(
      await tx.execute(sql`SELECT user_id, amount FROM cashback_entries WHERE source_transaction_id = ${transactionId} AND kind = 'EARN'`),
    )[0];
    if (!earned) return { error: "No cashback was awarded on that purchase." };
    const balanceKobo = await lockAccount(tx, earned.user_id);
    const takeKobo = Math.min(balanceKobo, toKobo(earned.amount));
    if (takeKobo <= 0) return { error: "The customer has already spent that cashback." };
    const inserted = await appendEntry(tx, {
      userId: earned.user_id,
      kind: "REVERSAL",
      amountKobo: takeKobo,
      sourceTransactionId: transactionId,
      balanceAfterKobo: balanceKobo - takeKobo,
      note: `Reversed by admin: ${reason}`.slice(0, 300),
      actor,
    });
    if (!inserted) return { error: "Cashback on that purchase was already reversed." };
    await setAccount(tx, earned.user_id, balanceKobo - takeKobo);
    return { reversed: koboToNumber(takeKobo) };
  });
  if ("reversed" in result) {
    void postPlatformPair({
      ref: `cashback:reverse:${transactionId}`,
      kind: "cashback_reverse",
      debitCode: "liability:cashback",
      creditCode: "expense:cashback",
      amountMinor: toKobo(result.reversed),
      sourceTable: "cashback_entries",
      sourceId: String(transactionId),
    });
  }
  return result;
}

/* ── Catch-up sweep ──────────────────────────────────────────────────── */

/**
 * Awards cashback for any confirmed purchase a completion path did not hand to the engine
 * (for instance a provider adapter added later). Idempotent, so it may run as often as wanted.
 */
export async function sweepCashbackAwards(limit = 200): Promise<number> {
  const due = rowsOf<{ id: number }>(
    await db.execute(sql`
      SELECT q.transaction_id AS id
        FROM cashback_quotes q
        JOIN transactions t ON t.id = q.transaction_id
       WHERE q.quote_amount > 0
         AND t.status = 'completed'
         AND q.created_at > now() - interval '30 days'
         AND NOT EXISTS (SELECT 1 FROM cashback_entries e WHERE e.source_transaction_id = q.transaction_id AND e.kind = 'EARN')
       ORDER BY q.transaction_id
       LIMIT ${limit}`),
  );
  let awarded = 0;
  for (const row of due) {
    const o = await awardBillCashback(Number(row.id)).catch(() => null);
    if (o?.awarded) awarded++;
  }
  return awarded;
}

/* ── Customer view ──────────────────────────────────────────────────── */

export async function cashbackSummary(userId: string) {
  const balance = await cashbackBalance(userId);
  const entryRows = rowsOf<any>(
    await db.execute(sql`
      SELECT id, kind, amount, source_transaction_id, balance_after, percent, note, created_at
        FROM cashback_entries WHERE user_id = ${userId}
       ORDER BY created_at DESC, id DESC LIMIT 50`),
  );
  const entries = entryRows.map((e) => ({
    id: e.id,
    kind: e.kind,
    amount: Number(e.amount),
    transactionId: e.source_transaction_id,
    balanceAfter: Number(e.balance_after),
    percent: e.percent === null ? null : Number(e.percent),
    note: e.note,
    createdAt: e.created_at,
  }));
  const pending = rowsOf<{ total: string | null }>(
    await db.execute(sql`
      SELECT COALESCE(SUM(q.quote_amount), 0) AS total
        FROM cashback_quotes q JOIN transactions t ON t.id = q.transaction_id
       WHERE q.user_id = ${userId} AND q.quote_amount > 0 AND t.status = 'processing'`),
  )[0];
  return { balance, pending: Number(pending?.total ?? 0), entries };
}
