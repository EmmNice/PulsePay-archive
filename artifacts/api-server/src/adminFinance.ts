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

export interface SourcedAmount {
  value: number;
  source: string;
  note?: string;
}

function amount(value: number, source: string, note?: string): SourcedAmount {
  return { value: Number(value.toFixed(2)), source, ...(note ? { note } : {}) };
}

const INTERNAL_TYPES = ["transfer_out", "transfer_in"];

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
    providerCost: SourcedAmount;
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
  const walletBalances = await scalar(
    db.select({ v: sql<string>`coalesce(sum(${wallets.balance}), 0)` }).from(wallets),
  );

  const vaultTotal = await scalar(
    db
      .select({ v: sql<string>`coalesce(sum(${vaultSavings.savedAmount}), 0)` })
      .from(vaultSavings)
      .where(and(eq(vaultSavings.isBroken, false), eq(vaultSavings.isCompleted, false))),
  );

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

  const [incomeTotals] = await db
    .select({
      gross: sql<string>`coalesce(sum(${platformRevenue.amount}), 0)`,
      settlement: sql<string>`coalesce(sum(${platformRevenue.wholesaleCost}), 0)`,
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

  const lossMaking = await scalar(
    db
      .select({ v: sql<number>`count(*)::int` })
      .from(platformRevenue)
      .where(sql`${platformRevenue.netMargin} < 0`),
  );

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
