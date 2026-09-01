/**
 * Admin financial position.
 *
 * WHAT WAS WRONG WITH THE PREVIOUS NUMBERS
 *
 * `storage.getAdminStats()` returned five figures, three of which could not be
 * relied on:
 *
 *   totalVolume — `SUM(amount)` over the whole transactions table. That sums
 *   debits and credits together, so it is neither money in nor money out nor the
 *   sum of the two; it includes failed and refunded rows as though they had
 *   settled; and because an internal transfer is written as two rows, every
 *   wallet-to-wallet payment was counted twice. The number had no definition.
 *
 *   totalRevenue — gross fees charged, presented as revenue. We pay the provider
 *   per transaction, and for token/zero-fee transfers that cost can exceed the
 *   fee, so gross overstates earnings and hides genuine losses.
 *
 *   totalSupportMessages — counted the `support_messages` table, which the
 *   unified case system replaced. The dashboard was reporting a number from a
 *   table nothing writes any more.
 *
 * And the most important figure for a payment business was simply absent: how much
 * customer money we are holding.
 *
 * `GET /api/admin/revenue` had its own version of the problem — it summed the most
 * recent 200 rows and labelled the result `total`.
 *
 * CUSTOMER MONEY IS NOT COMPANY MONEY
 *
 * The separation this file enforces is the one that matters. Customer funds are a
 * liability: money we hold and owe back. Platform revenue is income. Adding them
 * produces a figure that flatters the business and, in a regulated context, is the
 * kind of mistake that turns into a finding.
 *
 * So the response has four independent sections, and no total spans them:
 *
 *   customerFunds  — liability. Wallets + vaults + card balances.
 *   platformIncome — gross fees, provider cost, and net margin.
 *   flow           — money in and out of the platform's perimeter.
 *   integrity      — states that need attention, and reconciliation checks.
 *
 * EVERY FIGURE CARRIES ITS SOURCE
 *
 * Each value is returned with the query that produced it, because a number on an
 * admin dashboard with no provenance cannot be challenged, and the previous
 * figures were wrong in ways nobody could see from the UI.
 */

import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { db } from "./db";
import {
  wallets,
  vaultSavings,
  virtualCards,
  transactions,
  bankTransfers,
  platformRevenue,
  users,
} from "@workspace/db";

/** A figure plus where it came from, so it can be argued with. */
export interface SourcedAmount {
  value: number;
  source: string;
  note?: string;
}

function amount(value: number, source: string, note?: string): SourcedAmount {
  return { value: Number(value.toFixed(2)), source, ...(note ? { note } : {}) };
}

/**
 * Transaction types that move money between two PulsePay wallets.
 *
 * Excluded from money-in and money-out: an internal transfer changes who owns the
 * float, not how much float exists. Counting it as both inflow and outflow inflates
 * every volume figure and makes the platform look like it is processing money it
 * never received.
 */
const INTERNAL_TYPES = ["transfer_out", "transfer_in"];

/** Statuses that represent money that actually moved. */
const SETTLED = ["completed"];

export interface FinancialPosition {
  generatedAt: string;
  customerFunds: {
    total: SourcedAmount;
    walletBalances: SourcedAmount;
    vaultSavings: SourcedAmount;
    cardBalances: SourcedAmount;
    walletsWithBalance: number;
    largestSingleBalance: SourcedAmount;
  };
  platformIncome: {
    grossFees: SourcedAmount;
    /** The part of our fees that went to providers. grossFees - this = netMargin. */
    providerCost: SourcedAmount;
    /** Cash handed to providers including pass-through face value. Not a cost of revenue. */
    providerSettlement: SourcedAmount;
    netMargin: SourcedAmount;
    byType: { type: string; gross: number; providerCost: number; netMargin: number }[];
    lossMakingRows: SourcedAmount;
  };
  flow: {
    moneyIn: SourcedAmount;
    moneyOut: SourcedAmount;
    internalTransferVolume: SourcedAmount;
    netFlow: SourcedAmount;
    settledTransactionCount: number;
  };
  integrity: {
    pending: SourcedAmount;
    failed: SourcedAmount;
    refunded: SourcedAmount;
    transfersAwaitingConfirmation: SourcedAmount;
    transfersFlaggedForRefund: SourcedAmount;
    reconciliation: {
      walletSumMatchesLedger: boolean | null;
      ledgerDerivedFloat: SourcedAmount;
      difference: SourcedAmount;
      explanation: string;
    };
  };
  customers: { total: number; active: number; restricted: number };
}

async function scalar(query: Promise<{ v: string | number | null }[]>): Promise<number> {
  const [row] = await query;
  return Number(row?.v ?? 0);
}

export async function financialPosition(): Promise<FinancialPosition> {
  // ── Customer funds (liability) ─────────────────────────────────────────────
  const walletBalances = await scalar(
    db.select({ v: sql<string>`coalesce(sum(${wallets.balance}), 0)` }).from(wallets),
  );

  /*
   * Only vaults still holding money. A broken or completed vault has already been
   * swept back to the wallet, so including it would count the same naira twice —
   * once in the vault and once in the wallet it was returned to.
   */
  const vaultTotal = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${vaultSavings.savedAmount}), 0)` })
      .from(vaultSavings)
      .where(and(eq(vaultSavings.isBroken, false), eq(vaultSavings.isCompleted, false))),
  );

  /*
   * Terminated cards are excluded. Their balance column may still hold a figure,
   * but the card is dead at the issuer and the money has been returned — treating
   * it as a live liability would overstate what we owe.
   */
  const cardBalances = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${virtualCards.balance}), 0)` })
      .from(virtualCards)
      .where(ne(virtualCards.status, "terminated")),
  );

  const walletsWithBalance = await scalar(
    db
      .select({ v: sql<number>`count(*)::int` })
      .from(wallets)
      .where(sql`${wallets.balance} > 0`),
  );

  const largestBalance = await scalar(
    db.select({ v: sql<string>`coalesce(max(${wallets.balance}), 0)` }).from(wallets),
  );

  /*
   * ── Platform income ───────────────────────────────────────────────────────
   *
   * ## Why `cost` is derived rather than summed
   *
   * `platform_revenue.wholesale_cost` does not mean the same thing for every row, and
   * summing it produced a figure that was not merely imprecise but backwards.
   *
   *   transfer_margin      → wholesale_cost is a per-transaction provider FEE. It is a
   *                          genuine deduction from the fee we charged.
   *   airtime/data         → wholesale_cost is the FACE VALUE delivered to the customer
   *                          (see the recordRevenue call in routes.ts: `wholesaleCost:
   *                          discountedAmount`). The customer's own payment covers it. It
   *                          is a pass-through, not a cost of our revenue.
   *
   * Production made the consequence concrete: ₦181.36 of gross fees against ₦1,164.70 of
   * summed "provider cost" — a figure that reads as a ₦983 loss on a platform that has in
   * fact never lost money. Any operator shown those two numbers side by side would
   * reasonably conclude the pricing was catastrophically wrong.
   *
   * `net_margin` is per-row and correct in both cases, so the cost that actually reduces
   * our income is `gross − net`. Derived that way it is coherent by construction — the
   * invariant grossFees − costOfRevenue = netMargin holds for every row, every type and
   * every total, which is exactly what the summed column could not promise.
   *
   * The raw column is still reported, as `providerSettlement`, because "what did we hand
   * to providers" is a real question. It is just not this one.
   */
  const [incomeTotals] = await db
    .select({
      gross: sql<string>`coalesce(sum(${platformRevenue.amount}), 0)`,
      settlement: sql<string>`coalesce(sum(${platformRevenue.wholesaleCost}), 0)`,
      // Rows predating the margin columns record no cost. Falling back to the
      // gross fee treats them as pure margin, which is what they were before we
      // started tracking provider cost — better than counting them as zero.
      net: sql<string>`coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
      cost: sql<string>`coalesce(sum(${platformRevenue.amount}), 0) - coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
    })
    .from(platformRevenue);

  const byTypeRows = await db
    .select({
      type: platformRevenue.type,
      gross: sql<string>`coalesce(sum(${platformRevenue.amount}), 0)`,
      settlement: sql<string>`coalesce(sum(${platformRevenue.wholesaleCost}), 0)`,
      net: sql<string>`coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
      cost: sql<string>`coalesce(sum(${platformRevenue.amount}), 0) - coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
    })
    .from(platformRevenue)
    .groupBy(platformRevenue.type);

  /*
   * Transactions we lost money on. A token or promotional transfer still costs us
   * the provider fee, so net_margin can legitimately be negative. Surfacing the
   * count stops a loss-making fee structure hiding inside a positive total.
   */
  const lossMaking = await scalar(
    db
      .select({ v: sql<number>`count(*)::int` })
      .from(platformRevenue)
      .where(sql`${platformRevenue.netMargin} < 0`),
  );

  // ── Flow across the platform perimeter ────────────────────────────────────
  const moneyIn = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
      .from(transactions)
      .where(
        and(
          inArray(transactions.status, SETTLED),
          sql`${transactions.type} NOT IN ('transfer_out','transfer_in')`,
          sql`(${transactions.direction} = 'CREDIT' OR (${transactions.direction} IS NULL AND ${transactions.toWalletId} IS NOT NULL))`,
        ),
      ),
  );

  const moneyOut = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
      .from(transactions)
      .where(
        and(
          inArray(transactions.status, SETTLED),
          sql`${transactions.type} NOT IN ('transfer_out','transfer_in')`,
          sql`(${transactions.direction} = 'DEBIT' OR (${transactions.direction} IS NULL AND ${transactions.fromWalletId} IS NOT NULL AND ${transactions.toWalletId} IS NULL))`,
        ),
      ),
  );

  /*
   * Internal volume counts the debit leg only. Summing both legs would report
   * double the money that actually moved — the specific error in the old
   * totalVolume figure.
   */
  const internalVolume = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
      .from(transactions)
      .where(and(inArray(transactions.status, SETTLED), eq(transactions.type, "transfer_out"))),
  );

  const settledCount = await scalar(
    db
      .select({ v: sql<number>`count(*)::int` })
      .from(transactions)
      .where(inArray(transactions.status, SETTLED)),
  );

  // ── Integrity ─────────────────────────────────────────────────────────────
  const pendingAmount = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
      .from(transactions)
      .where(inArray(transactions.status, ["processing", "pending"])),
  );
  const failedAmount = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
      .from(transactions)
      .where(eq(transactions.status, "failed")),
  );
  const refundedAmount = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
      .from(transactions)
      .where(eq(transactions.status, "refunded")),
  );

  const transfersPending = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${bankTransfers.amount}), 0)` })
      .from(bankTransfers)
      .where(eq(bankTransfers.status, "pending")),
  );
  const transfersFlagged = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${bankTransfers.amount}), 0)` })
      .from(bankTransfers)
      .where(eq(bankTransfers.refundStatus, "REQUESTED")),
  );

  /*
   * Reconciliation: does the sum of wallet balances match what the ledger says
   * should be there?
   *
   * The ledger-derived figure is the sum of the LATEST recorded balance snapshot
   * per wallet, not a replay of every movement. Replaying would disagree with
   * reality for any wallet touched before the snapshot columns existed, and would
   * report a false break rather than a real one.
   *
   * A non-zero difference is a signal to investigate, not proof of loss: a wallet
   * mutated by a path that did not write a ledger row would show up here, which is
   * exactly what this check is for.
   */
  // Raw SQL because DISTINCT ON has no query-builder equivalent. `db.execute`
  // returns a driver result object rather than an array, and the shape differs
  // between node-postgres and PGlite, so unwrap defensively.
  const ledgerResult: any = await db.execute(sql`
      SELECT coalesce(sum(latest.balance), 0) AS v
      FROM (
        SELECT DISTINCT ON (w.id) w.id, t.available_balance_after AS balance
        FROM wallets w
        JOIN transactions t
          ON (t.from_wallet_id = w.id OR t.to_wallet_id = w.id)
        WHERE t.available_balance_after IS NOT NULL
        ORDER BY w.id, t.created_at DESC, t.id DESC
      ) latest
    `);
  const ledgerRows: any[] = Array.isArray(ledgerResult) ? ledgerResult : (ledgerResult?.rows ?? []);
  const ledgerFloat = Number(ledgerRows[0]?.v ?? 0);

  const difference = Number((walletBalances - ledgerFloat).toFixed(2));

  const customerTotal = await scalar(
    db.select({ v: sql<number>`count(*)::int` }).from(users),
  );
  const restricted = await scalar(
    db
      .select({ v: sql<number>`count(*)::int` })
      .from(users)
      .where(sql`${users.deletionState} <> 'ACTIVE'`),
  );

  const fundsTotal = walletBalances + vaultTotal + cardBalances;

  return {
    generatedAt: new Date().toISOString(),
    customerFunds: {
      total: amount(
        fundsTotal,
        "SUM(wallets.balance) + SUM(vault_savings.saved_amount WHERE not broken/completed) + SUM(virtual_cards.balance WHERE status <> 'terminated')",
        "A liability, not income. This is money held on behalf of customers and owed back to them.",
      ),
      walletBalances: amount(walletBalances, "SUM(wallets.balance)"),
      vaultSavings: amount(
        vaultTotal,
        "SUM(vault_savings.saved_amount) WHERE is_broken = false AND is_completed = false",
        "Broken and completed vaults are excluded: their money has already been swept back to the wallet and would otherwise be counted twice.",
      ),
      cardBalances: amount(
        cardBalances,
        "SUM(virtual_cards.balance) WHERE status <> 'terminated'",
        "Terminated cards are excluded — the card is dead at the issuer and the balance returned.",
      ),
      walletsWithBalance,
      largestSingleBalance: amount(largestBalance, "MAX(wallets.balance)"),
    },
    platformIncome: {
      grossFees: amount(
        Number(incomeTotals?.gross ?? 0),
        "SUM(platform_revenue.amount)",
        "Fees charged to customers before provider cost. Not profit.",
      ),
      providerCost: amount(
        Number(incomeTotals?.cost ?? 0),
        "SUM(platform_revenue.amount) - SUM(COALESCE(platform_revenue.net_margin, platform_revenue.amount))",
        "The part of our fees that went to providers. Derived from net margin rather than summed from wholesale_cost, because that column holds a per-transaction fee for transfers but the airtime FACE VALUE for top-ups — summing the two reported ₦1,164 of cost against ₦181 of fees, which reads as a loss that never happened. Derived this way, grossFees - providerCost = netMargin always holds.",
      ),
      providerSettlement: amount(
        Number(incomeTotals?.settlement ?? 0),
        "SUM(platform_revenue.wholesale_cost)",
        "Cash handed to providers on these operations, including airtime and data face value the customer already paid for. A pass-through, NOT a cost of our revenue — do not subtract it from gross fees.",
      ),
      netMargin: amount(
        Number(incomeTotals?.net ?? 0),
        "SUM(COALESCE(platform_revenue.net_margin, platform_revenue.amount))",
        "Gross fees less provider cost. This is the earnings figure.",
      ),
      byType: byTypeRows.map((r) => ({
        type: r.type,
        gross: Number(Number(r.gross).toFixed(2)),
        providerCost: Number(Number(r.cost).toFixed(2)),
        netMargin: Number(Number(r.net).toFixed(2)),
      })),
      lossMakingRows: amount(
        lossMaking,
        "COUNT(*) FROM platform_revenue WHERE net_margin < 0",
        "Operations that cost more in provider fees than they earned. Expected for token and promotional transfers; a rising count means the fee structure is losing money.",
      ),
    },
    flow: {
      moneyIn: amount(
        moneyIn,
        "SUM(transactions.amount) WHERE status = 'completed' AND type NOT IN ('transfer_out','transfer_in') AND direction = 'CREDIT'",
        "Money entering the platform. Internal transfers are excluded because they move float between customers without changing how much float exists.",
      ),
      moneyOut: amount(
        moneyOut,
        "SUM(transactions.amount) WHERE status = 'completed' AND type NOT IN ('transfer_out','transfer_in') AND direction = 'DEBIT'",
      ),
      internalTransferVolume: amount(
        internalVolume,
        "SUM(transactions.amount) WHERE status = 'completed' AND type = 'transfer_out'",
        "Debit leg only. Summing both legs of a double entry reports twice the money that moved.",
      ),
      netFlow: amount(moneyIn - moneyOut, "moneyIn - moneyOut"),
      settledTransactionCount: settledCount,
    },
    integrity: {
      pending: amount(
        pendingAmount,
        "SUM(transactions.amount) WHERE status IN ('processing','pending')",
        "Outcome not yet confirmed with the provider.",
      ),
      failed: amount(failedAmount, "SUM(transactions.amount) WHERE status = 'failed'"),
      refunded: amount(refundedAmount, "SUM(transactions.amount) WHERE status = 'refunded'"),
      transfersAwaitingConfirmation: amount(
        transfersPending,
        "SUM(bank_transfers.amount) WHERE status = 'pending'",
        "Customer already debited; payout not yet confirmed. Requery before refunding.",
      ),
      transfersFlaggedForRefund: amount(
        transfersFlagged,
        "SUM(bank_transfers.amount) WHERE refund_status = 'REQUESTED'",
        "Awaiting admin approval to return to the customer.",
      ),
      reconciliation: {
        walletSumMatchesLedger: Math.abs(difference) < 0.01,
        ledgerDerivedFloat: amount(
          ledgerFloat,
          "SUM of the latest available_balance_after snapshot per wallet",
        ),
        difference: amount(difference, "SUM(wallets.balance) - ledgerDerivedFloat"),
        explanation:
          "Compares live wallet balances against the last balance the ledger recorded " +
          "for each wallet. A non-zero difference is a signal to investigate, not proof " +
          "of loss — it is expected for wallets last touched before balance snapshots " +
          "were introduced, and it is how a wallet mutated without a ledger row would " +
          "become visible.",
      },
    },
    customers: {
      total: customerTotal,
      active: customerTotal - restricted,
      restricted,
    },
  };
}
