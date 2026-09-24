export interface WalletLedgerRow {
  id: number;
  direction: "CREDIT" | "DEBIT";
  amount: number;
  balanceBefore: number | null;
  balanceAfter: number | null;
}

export interface WalletBalanceSnapshot {
  walletId: number;
  currency: string;
  storedBalance: number;
  rows: WalletLedgerRow[];
}

export type WalletDriftKind =
  | "ROW_ARITHMETIC"
  | "CONTINUITY_BREAK"
  | "STORED_ABOVE_LEDGER"
  | "STORED_BELOW_LEDGER";

export interface ContinuityBreak {
  previousRowId: number;
  rowId: number;
  expectedOpening: number;
  actualOpening: number;
  delta: number;
}

export interface RowArithmeticFault {
  rowId: number;
  direction: "CREDIT" | "DEBIT";
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  discrepancy: number;
}

export type WalletDriftVerdict =
  | {
      drifted: false;
      reason: "AGREES" | "NOT_VERIFIABLE";
    }
  | {
      drifted: true;
      kinds: WalletDriftKind[];
      severity: "critical" | "high";
      breaks: ContinuityBreak[];
      arithmetic: RowArithmeticFault[];
      storedMinusLedgerHead: number | null;
      netUnexplained: number;
      detail: string;
    };

function minor(amount: number): number {
  return Math.round(amount * 100);
}

function major(aMinor: number, bMinor: number): number {
  return (aMinor - bMinor) / 100;
}

export function classifyWalletBalanceDrift(snapshot: WalletBalanceSnapshot): WalletDriftVerdict {
  const stored = minor(snapshot.storedBalance);
  const verifiable = snapshot.rows.filter(
    (r) => r.balanceBefore !== null && r.balanceAfter !== null,
  );

  if (verifiable.length === 0) {
    if (stored === 0) return { drifted: false, reason: "NOT_VERIFIABLE" };
    return {
      drifted: true,
      kinds: [stored > 0 ? "STORED_ABOVE_LEDGER" : "STORED_BELOW_LEDGER"],
      severity: stored > 0 ? "critical" : "high",
      breaks: [],
      arithmetic: [],
      storedMinusLedgerHead: major(stored, 0),
      netUnexplained: major(stored, 0),
      detail:
        `The wallet holds ${snapshot.storedBalance} ${snapshot.currency} but has no ledger ` +
        `row carrying a balance snapshot — there is no recorded movement to account for it.`,
    };
  }

  const kinds = new Set<WalletDriftKind>();
  const breaks: ContinuityBreak[] = [];
  const arithmetic: RowArithmeticFault[] = [];

  for (const row of verifiable) {
    const before = minor(row.balanceBefore as number);
    const after = minor(row.balanceAfter as number);
    const signed = row.direction === "CREDIT" ? minor(row.amount) : -minor(row.amount);
    if (after - before !== signed) {
      kinds.add("ROW_ARITHMETIC");
      arithmetic.push({
        rowId: row.id,
        direction: row.direction,
        amount: row.amount,
        balanceBefore: row.balanceBefore as number,
        balanceAfter: row.balanceAfter as number,
        discrepancy: major(after - before, signed),
      });
    }
  }

  let breakTotalMinor = 0;
  for (let i = 1; i < verifiable.length; i += 1) {
    const prev = verifiable[i - 1];
    const cur = verifiable[i];
    const prevAfter = minor(prev.balanceAfter as number);
    const curBefore = minor(cur.balanceBefore as number);
    if (curBefore !== prevAfter) {
      kinds.add("CONTINUITY_BREAK");
      breaks.push({
        previousRowId: prev.id,
        rowId: cur.id,
        expectedOpening: prev.balanceAfter as number,
        actualOpening: cur.balanceBefore as number,
        delta: major(curBefore, prevAfter),
      });
      breakTotalMinor += curBefore - prevAfter;
    }
  }

  const ledgerHead = minor(verifiable[verifiable.length - 1].balanceAfter as number);
  const headDeltaMinor = stored - ledgerHead;
  if (headDeltaMinor > 0) kinds.add("STORED_ABOVE_LEDGER");
  else if (headDeltaMinor < 0) kinds.add("STORED_BELOW_LEDGER");

  if (kinds.size === 0) {
    return { drifted: false, reason: "AGREES" };
  }

  const netUnexplainedMinor = breakTotalMinor + headDeltaMinor;

  const parts: string[] = [];
  for (const b of breaks) {
    parts.push(
      `between rows ${b.previousRowId} and ${b.rowId} the balance ` +
        `${b.delta < 0 ? "fell" : "rose"} by ${Math.abs(b.delta)} with no row ` +
        `(closed ${b.expectedOpening}, reopened ${b.actualOpening})`,
    );
  }
  for (const a of arithmetic) {
    parts.push(
      `row ${a.rowId} is internally inconsistent: ${a.balanceBefore} ` +
        `${a.direction === "CREDIT" ? "+" : "−"} ${a.amount} ≠ ${a.balanceAfter}`,
    );
  }
  if (headDeltaMinor !== 0) {
    parts.push(
      `the stored balance ${snapshot.storedBalance} is ${major(stored, ledgerHead)} ` +
        `${headDeltaMinor > 0 ? "above" : "below"} where the ledger ends ` +
        `(${verifiable[verifiable.length - 1].balanceAfter})`,
    );
  }

  return {
    drifted: true,
    kinds: [...kinds],
    severity: netUnexplainedMinor > 0 ? "critical" : "high",
    breaks,
    arithmetic,
    storedMinusLedgerHead: major(stored, ledgerHead),
    netUnexplained: netUnexplainedMinor / 100,
    detail: parts.join("; "),
  };
}
