/**
 * WALLET_BALANCE_DRIFT — does a wallet's stored balance agree with its own ledger?
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this exists
 *
 * On 2026-08-01 wallet 1's balance dropped by ₦5,000 with no transaction to account for it:
 * one ledger row closed at ₦6,800 and the next opened at ₦1,800, and nothing recorded the
 * ₦5,000 that left in between. It predates all of this year's card work and was found only
 * by reading the ledger by hand during a forensic pass. A detector would have caught it on
 * the next sweep.
 *
 * The card side has `cards/balanceDrift.ts`, which compares three figures because a card has
 * an external authority — the issuer. A wallet has no external authority: PulsePay's own
 * records ARE the authority. So this compares the wallet against ITSELF, in the two ways its
 * own data can disagree:
 *
 *   1. the running-balance snapshots must form a continuous chain — each row must open where
 *      the previous one closed; and
 *   2. the stored `wallets.balance` must equal where that chain ends.
 *
 * A break in either is money that moved with no row, or a row with no money — and both are
 * the shape of the ₦5,000.
 *
 * ## Detection only — it moves no money and writes no balance
 *
 * Identical stance to the card detector and to `bills/reconciliationExceptions.ts`, for the
 * identical reason: the faults this system is recovering from were automated processes that
 * decided, on no evidence, what had happened and moved money on it. A detector allowed to
 * "correct" a balance would be that mistake again. It reads, compares, records and alarms.
 * A human resolves it with the figures in front of them.
 *
 * ## Why the snapshots, and not a sum from zero
 *
 * The obvious check is `SUM(credits) − SUM(debits)` against the stored balance. It is
 * rejected deliberately: it assumes the wallet began at zero and that every movement in its
 * whole history left a row, and neither is guaranteed — a purged old row or a balance seeded
 * without a transaction would make it cry drift on every affected wallet, which trains
 * operators to ignore it.
 *
 * The running-balance snapshots (`available_balance_before` / `available_balance_after`,
 * written atomically inside every `storage.creditWallet` / `debitWallet`) are ABSOLUTE
 * balances, not deltas. So a consistent chain of them needs no complete history: it can begin
 * at any point and still prove local continuity. That is strictly stronger evidence, and it
 * localises the break to the exact pair of rows — which is what an investigator actually
 * needs.
 *
 * ## What counts as a ledger row here, and why status is NOT the filter
 *
 * A row belongs to the balance trajectory when it carries a snapshot, because a snapshot is
 * written in the same transaction as the balance mutation and nowhere else. Status is the
 * wrong filter and would manufacture drift: an external transfer debits the wallet and writes
 * its row as `pending` (the hold, `routes.ts`), so filtering to `completed` would drop a row
 * whose money really did leave the wallet, and the sweep would report the resulting "gap" as
 * a break. Presence of a snapshot is the exact, status-independent signal that the balance
 * moved.
 *
 * ## Attribution: whose snapshot is this?
 *
 * A single internal transfer writes TWO rows, each carrying BOTH wallet ids: a `transfer_out`
 * row whose snapshot is the SENDER's trajectory, and a `transfer_in` row whose snapshot is the
 * RECIPIENT's. So a row's snapshot belongs to the wallet on the side that matches its
 * `direction` — the sender for a DEBIT, the recipient for a CREDIT — NOT simply to whichever
 * id is non-null. The sweep does this attribution in SQL; this module receives rows already
 * attributed to one wallet and trusts that.
 */

/** One snapshot-bearing ledger row, already attributed to the wallet under examination. */
export interface WalletLedgerRow {
  id: number;
  /**
   * The direction for THIS wallet: `CREDIT` when the wallet received, `DEBIT` when it paid.
   * Determines the sign of `amount` against the snapshots.
   */
  direction: "CREDIT" | "DEBIT";
  /** Always positive, in major units. */
  amount: number;
  /** `available_balance_before`. Null only for a legacy row that predates the snapshots. */
  balanceBefore: number | null;
  /** `available_balance_after`. Null only for a legacy row that predates the snapshots. */
  balanceAfter: number | null;
}

export interface WalletBalanceSnapshot {
  walletId: number;
  currency: string;
  /** `wallets.balance`. */
  storedBalance: number;
  /**
   * The wallet's snapshot-bearing rows, OLDEST FIRST, ordered by `(created_at, id)`.
   * The sweep supplies these already filtered to rows carrying a snapshot and attributed to
   * this wallet by direction.
   */
  rows: WalletLedgerRow[];
}

export type WalletDriftKind =
  /** A row's own arithmetic is wrong: `after` is not `before` ± the row's amount. */
  | "ROW_ARITHMETIC"
  /** Two adjacent rows disagree: one opened at a balance the previous did not close at. */
  | "CONTINUITY_BREAK"
  /** The stored balance is higher than where the ledger chain ends. Spendable, unbacked. */
  | "STORED_ABOVE_LEDGER"
  /** The stored balance is lower than where the ledger chain ends. The customer is short. */
  | "STORED_BELOW_LEDGER";

/** A localised continuity break — the two rows and the money unaccounted for between them. */
export interface ContinuityBreak {
  previousRowId: number;
  rowId: number;
  /** Where the previous row closed. */
  expectedOpening: number;
  /** Where this row actually opened. */
  actualOpening: number;
  /** `actualOpening − expectedOpening`. Positive: money appeared. Negative: money vanished. */
  delta: number;
}

/** A row whose own before/after/amount do not agree. */
export interface RowArithmeticFault {
  rowId: number;
  direction: "CREDIT" | "DEBIT";
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  /** `after − (before ± amount)`. The amount by which the row's own maths is off. */
  discrepancy: number;
}

export type WalletDriftVerdict =
  | {
      drifted: false;
      /**
       * `AGREES` — the chain is continuous and ends at the stored balance.
       * `NOT_VERIFIABLE` — no snapshot-bearing rows to check, and the stored balance is zero,
       *   so there is nothing to disagree with (a fresh or fully-legacy wallet).
       */
      reason: "AGREES" | "NOT_VERIFIABLE";
    }
  | {
      drifted: true;
      kinds: WalletDriftKind[];
      severity: "critical" | "high";
      /** Every continuity break found, in order. */
      breaks: ContinuityBreak[];
      /** Every row whose own arithmetic is inconsistent. */
      arithmetic: RowArithmeticFault[];
      /** Stored balance minus where the chain ends. Null when the chain has no usable end. */
      storedMinusLedgerHead: number | null;
      /**
       * Net money the ledger cannot explain, signed. Positive means the wallet shows MORE
       * than its records justify — spendable value with no backing, which is PulsePay's
       * exposure and the reason such a case is critical.
       */
      netUnexplained: number;
      detail: string;
    };

/**
 * Compare in MINOR units.
 *
 * Balances are `numeric` in Postgres and arrive here as JS numbers; naive float subtraction
 * reintroduces the dust the `money` module exists to avoid, and a comparison on that dust
 * would report a financial break where there is none. Rounding to the kobo makes the
 * comparison exact — this is not a tolerance band. A band is where a real one-kobo leak hides.
 */
function minor(amount: number): number {
  return Math.round(amount * 100);
}

/** Major-unit difference from two minor-unit figures, without reintroducing float dust. */
function major(aMinor: number, bMinor: number): number {
  return (aMinor - bMinor) / 100;
}

export function classifyWalletBalanceDrift(snapshot: WalletBalanceSnapshot): WalletDriftVerdict {
  const stored = minor(snapshot.storedBalance);
  const verifiable = snapshot.rows.filter(
    (r) => r.balanceBefore !== null && r.balanceAfter !== null,
  );

  /*
   * Nothing to check. A wallet with no snapshot-bearing rows can only be judged against zero:
   * a fresh wallet is 0 and agrees trivially, and a non-zero balance with no ledger at all is
   * a genuine finding (money with no record whatsoever).
   */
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

  // ── Each row's own arithmetic ────────────────────────────────────────────────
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

  // ── Continuity between adjacent rows ─────────────────────────────────────────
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

  // ── Stored balance against the end of the chain ──────────────────────────────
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
    /*
     * Critical when the net unexplained amount is POSITIVE — the wallet shows more money than
     * its own records justify, which is spendable, unbacked value and PulsePay's exposure.
     * A negative net (the customer is short, as with the ₦5,000) is high: wrong and owed, but
     * not a route to PulsePay paying out money that was never funded.
     */
    severity: netUnexplainedMinor > 0 ? "critical" : "high",
    breaks,
    arithmetic,
    storedMinusLedgerHead: major(stored, ledgerHead),
    netUnexplained: netUnexplainedMinor / 100,
    detail: parts.join("; "),
  };
}
