import { and, eq, sql } from "drizzle-orm";

import { walletBalanceDrift, wallets } from "@workspace/db";

import { db, executeRows } from "../db";
import { logSecurityEvent } from "../securityTelemetry";
import {
  classifyWalletBalanceDrift,
  type WalletBalanceSnapshot,
  type WalletLedgerRow,
} from "./balanceDrift";

export interface WalletDriftSweepSummary {
  examined: number;
  agreed: number;
  notVerifiable: number;
  drifted: number;
  errors: number;
}

interface AttributedRow {
  wallet_id: number | string;
  id: number | string;
  eff_dir: string;
  amount: string | number;
  bal_before: string | number | null;
  bal_after: string | number | null;
}

export async function walletLedgerRows(): Promise<Map<number, WalletLedgerRow[]>> {
  const rows = await executeRows<AttributedRow>(sql`
    SELECT
      t.id,
      COALESCE(t.direction,
               CASE WHEN t.from_wallet_id IS NULL THEN 'CREDIT' ELSE 'DEBIT' END) AS eff_dir,
      CASE
        WHEN COALESCE(t.direction,
                      CASE WHEN t.from_wallet_id IS NULL THEN 'CREDIT' ELSE 'DEBIT' END) = 'CREDIT'
          THEN t.to_wallet_id
        ELSE t.from_wallet_id
      END AS wallet_id,
      t.amount,
      t.available_balance_before AS bal_before,
      t.available_balance_after  AS bal_after
    FROM transactions t
    WHERE t.available_balance_after IS NOT NULL
      AND (CASE
             WHEN COALESCE(t.direction,
                           CASE WHEN t.from_wallet_id IS NULL THEN 'CREDIT' ELSE 'DEBIT' END) = 'CREDIT'
               THEN t.to_wallet_id
             ELSE t.from_wallet_id
           END) IS NOT NULL
    ORDER BY wallet_id, t.created_at, t.id
  `);

  const map = new Map<number, WalletLedgerRow[]>();
  for (const r of rows) {
    const walletId = Number(r.wallet_id);
    const ledger = map.get(walletId) ?? [];
    ledger.push({
      id: Number(r.id),
      direction: r.eff_dir === "CREDIT" ? "CREDIT" : "DEBIT",
      amount: Number(r.amount ?? 0),
      balanceBefore: r.bal_before == null ? null : Number(r.bal_before),
      balanceAfter: r.bal_after == null ? null : Number(r.bal_after),
    });
    map.set(walletId, ledger);
  }
  return map;
}

function relatedIdsFor(
  verdict: Extract<ReturnType<typeof classifyWalletBalanceDrift>, { drifted: true }>,
): string {
  const ids = new Set<number>();
  for (const b of verdict.breaks) {
    ids.add(b.previousRowId);
    ids.add(b.rowId);
  }
  for (const a of verdict.arithmetic) ids.add(a.rowId);
  return [...ids].slice(0, 50).join(",");
}

async function recordDrift(args: {
  wallet: { id: number; userId: string; currency: string };
  snapshot: WalletBalanceSnapshot;
  verdict: Extract<ReturnType<typeof classifyWalletBalanceDrift>, { drifted: true }>;
}): Promise<{ isNew: boolean }> {
  const { wallet, snapshot, verdict } = args;
  const values = {
    walletId: wallet.id,
    userId: wallet.userId,
    currency: snapshot.currency,
    kinds: verdict.kinds.join(","),
    severity: verdict.severity,
    storedBalance: String(snapshot.storedBalance),
    ledgerHead:
      verdict.storedMinusLedgerHead === null
        ? null
        : String(snapshot.storedBalance - verdict.storedMinusLedgerHead),
    storedMinusLedgerHead:
      verdict.storedMinusLedgerHead === null ? null : String(verdict.storedMinusLedgerHead),
    netUnexplained: String(verdict.netUnexplained),
    breakCount: verdict.breaks.length,
    arithmeticFaultCount: verdict.arithmetic.length,
    detail: verdict.detail,
    relatedTransactionIds: relatedIdsFor(verdict),
  };

  const inserted = await db
    .insert(walletBalanceDrift)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: walletBalanceDrift.id });

  if (inserted.length > 0) return { isNew: true };

  await db
    .update(walletBalanceDrift)
    .set({
      kinds: values.kinds,
      severity: values.severity,
      storedBalance: values.storedBalance,
      ledgerHead: values.ledgerHead,
      storedMinusLedgerHead: values.storedMinusLedgerHead,
      netUnexplained: values.netUnexplained,
      breakCount: values.breakCount,
      arithmeticFaultCount: values.arithmeticFaultCount,
      detail: values.detail,
      relatedTransactionIds: values.relatedTransactionIds,
      lastCheckedAt: new Date(),
      checkCount: sql`${walletBalanceDrift.checkCount} + 1`,
    })
    .where(and(eq(walletBalanceDrift.walletId, wallet.id), eq(walletBalanceDrift.status, "OPEN")));
  return { isNew: false };
}

export async function sweepWalletBalanceDrift(): Promise<WalletDriftSweepSummary> {
  const summary: WalletDriftSweepSummary = {
    examined: 0,
    agreed: 0,
    notVerifiable: 0,
    drifted: 0,
    errors: 0,
  };

  const [ledgerByWallet, allWallets] = await Promise.all([
    walletLedgerRows(),
    db
      .select({
        id: wallets.id,
        userId: wallets.userId,
        currency: wallets.currency,
        balance: wallets.balance,
      })
      .from(wallets),
  ]);

  for (const wallet of allWallets) {
    summary.examined += 1;
    try {
      const snapshot: WalletBalanceSnapshot = {
        walletId: wallet.id,
        currency: wallet.currency ?? "NGN",
        storedBalance: Number(wallet.balance ?? 0),
        rows: ledgerByWallet.get(wallet.id) ?? [],
      };

      const verdict = classifyWalletBalanceDrift(snapshot);
      if (!verdict.drifted) {
        if (verdict.reason === "AGREES") summary.agreed += 1;
        else summary.notVerifiable += 1;
        continue;
      }

      summary.drifted += 1;
      const { isNew } = await recordDrift({
        wallet: { id: wallet.id, userId: wallet.userId, currency: wallet.currency ?? "NGN" },
        snapshot,
        verdict,
      });

      if (isNew) {
        logSecurityEvent("wallet_balance_drift", {
          userId: wallet.userId,
          severity: verdict.severity,
          endpoint: "wallet/driftSweep",
          details:
            `Wallet ${wallet.id} (${snapshot.currency}): ${verdict.kinds.join(", ")}. ` +
            `Stored ${snapshot.storedBalance}, ledger ends at ` +
            `${snapshot.storedBalance - (verdict.storedMinusLedgerHead ?? 0)}. ${verdict.detail}. ` +
            `No balance has been changed — this needs a person.`,
        }).catch(() => {});
        console.error(
          `[WalletDrift] ${verdict.severity.toUpperCase()} wallet ${wallet.id}: ` +
            `stored=${snapshot.storedBalance} net_unexplained=${verdict.netUnexplained}`,
        );
      }
    } catch (e: any) {
      summary.errors += 1;
      console.error(`[WalletDrift] error on wallet ${wallet.id}:`, e?.message);
    }
  }

  console.log(
    `[WalletDrift] examined ${summary.examined}: agreed ${summary.agreed}, ` +
      `not-verifiable ${summary.notVerifiable}, DRIFTED ${summary.drifted}, errors ${summary.errors}.`,
  );
  return summary;
}
