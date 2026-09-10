/**
 * The rules for deciding a wallet's stored balance disagrees with its own ledger.
 *
 * These are pure — no database. The sweep that gathers the rows is tested separately against a
 * real Postgres in `walletDriftSweep.db.test.ts`; this pins the arithmetic and the verdicts,
 * including the ₦5,000 that left wallet 1 on 2026-08-01 with no transaction to account for it.
 */
import { describe, it, expect } from "vitest";

import {
  classifyWalletBalanceDrift,
  type WalletBalanceSnapshot,
  type WalletLedgerRow,
} from "../balanceDrift";

const row = (
  id: number,
  direction: "CREDIT" | "DEBIT",
  amount: number,
  before: number | null,
  after: number | null,
): WalletLedgerRow => ({ id, direction, amount, balanceBefore: before, balanceAfter: after });

const snap = (storedBalance: number, rows: WalletLedgerRow[]): WalletBalanceSnapshot => ({
  walletId: 1,
  currency: "NGN",
  storedBalance,
  rows,
});

describe("a continuous chain that ends at the stored balance", () => {
  it("agrees", () => {
    const v = classifyWalletBalanceDrift(
      snap(1800, [
        row(1, "CREDIT", 5000, 1800, 6800),
        row(2, "DEBIT", 5000, 6800, 1800),
      ]),
    );
    expect(v.drifted).toBe(false);
    expect((v as any).reason).toBe("AGREES");
  });
});

describe("the wallet-1 gap: ₦5,000 left with no row", () => {
  /*
   * The exact shape from the forensic pass: one row closed at ₦6,800, the next opened at
   * ₦1,800, and nothing recorded the ₦5,000 in between.
   */
  const verdict = classifyWalletBalanceDrift(
    snap(1800, [
      row(13, "CREDIT", 800, 6000, 6800),
      row(17, "DEBIT", 0, 1800, 1800),
    ]),
  );

  it("is a drift", () => {
    expect(verdict.drifted).toBe(true);
  });

  it("names it a continuity break", () => {
    expect((verdict as any).kinds).toContain("CONTINUITY_BREAK");
  });

  it("localises the break to the two rows and the missing amount", () => {
    const v = verdict as any;
    expect(v.breaks).toHaveLength(1);
    expect(v.breaks[0]).toMatchObject({
      previousRowId: 13,
      rowId: 17,
      expectedOpening: 6800,
      actualOpening: 1800,
      delta: -5000,
    });
  });

  it("is high, not critical: the customer is short, PulsePay is not over-exposed", () => {
    // Money vanished (net negative). Critical is reserved for money that APPEARED unbacked.
    expect((verdict as any).severity).toBe("high");
    expect((verdict as any).netUnexplained).toBe(-5000);
  });
});

describe("money that appeared with no row is critical", () => {
  it("flags an unbacked surplus as critical", () => {
    const v = classifyWalletBalanceDrift(
      snap(6800, [
        row(1, "CREDIT", 800, 1000, 1800),
        // Reopens ₦5,000 higher than it closed — unbacked money, and the stored balance holds it.
        row(2, "CREDIT", 0, 6800, 6800),
      ]),
    ) as any;
    expect(v.drifted).toBe(true);
    expect(v.kinds).toContain("CONTINUITY_BREAK");
    expect(v.netUnexplained).toBe(5000);
    expect(v.severity).toBe("critical");
  });
});

describe("the stored balance against where the chain ends", () => {
  it("flags stored ABOVE the ledger head as critical (spendable, unbacked)", () => {
    const v = classifyWalletBalanceDrift(
      snap(2000, [row(1, "CREDIT", 1000, 0, 1000)]),
    ) as any;
    expect(v.kinds).toContain("STORED_ABOVE_LEDGER");
    expect(v.storedMinusLedgerHead).toBe(1000);
    expect(v.severity).toBe("critical");
  });

  it("flags stored BELOW the ledger head as high (customer short)", () => {
    const v = classifyWalletBalanceDrift(
      snap(500, [row(1, "CREDIT", 1000, 0, 1000)]),
    ) as any;
    expect(v.kinds).toContain("STORED_BELOW_LEDGER");
    expect(v.storedMinusLedgerHead).toBe(-500);
    expect(v.severity).toBe("high");
  });
});

describe("a row whose own arithmetic is wrong", () => {
  it("is flagged with the discrepancy", () => {
    // A credit of 1000 that only moved the balance 900.
    const v = classifyWalletBalanceDrift(
      snap(900, [row(7, "CREDIT", 1000, 0, 900)]),
    ) as any;
    expect(v.kinds).toContain("ROW_ARITHMETIC");
    expect(v.arithmetic).toHaveLength(1);
    expect(v.arithmetic[0]).toMatchObject({ rowId: 7, discrepancy: -100 });
  });
});

describe("a wallet with no snapshot-bearing rows", () => {
  it("agrees quietly when the balance is zero", () => {
    const v = classifyWalletBalanceDrift(snap(0, []));
    expect(v.drifted).toBe(false);
    expect((v as any).reason).toBe("NOT_VERIFIABLE");
  });

  it("is a critical finding when it holds money with no ledger at all", () => {
    const v = classifyWalletBalanceDrift(snap(5000, [])) as any;
    expect(v.drifted).toBe(true);
    expect(v.kinds).toContain("STORED_ABOVE_LEDGER");
    expect(v.severity).toBe("critical");
    expect(v.netUnexplained).toBe(5000);
  });

  it("is high when the stored balance is negative with no ledger", () => {
    // The DB constraint forbids a negative balance, but the classifier must not assume it.
    const v = classifyWalletBalanceDrift(snap(-100, [])) as any;
    expect(v.kinds).toContain("STORED_BELOW_LEDGER");
    expect(v.severity).toBe("high");
  });
});

describe("legacy rows without snapshots are skipped, not guessed", () => {
  it("checks continuity only across rows that carry snapshots", () => {
    /*
     * A null-snapshot row cannot anchor a comparison. The chain here is the two snapshot rows,
     * which are continuous — the null row between them must not be treated as a break.
     */
    const v = classifyWalletBalanceDrift(
      snap(1800, [
        row(1, "CREDIT", 5000, 1800, 6800),
        row(2, "DEBIT", 5000, null, null),
        row(3, "CREDIT", 0, 6800, 6800),
        row(4, "DEBIT", 5000, 6800, 1800),
      ]),
    );
    // Rows 1→3→4 form a continuous chain (1800→6800, 6800→6800, 6800→1800); row 2 is skipped.
    expect(v.drifted).toBe(false);
  });
});

describe("float dust is not a discrepancy", () => {
  it("compares in kobo, so binary noise does not read as drift", () => {
    /*
     * `0.07 * 100 === 7.000000000000001` and `0.08 * 100 === 8.000000000000002`, so the
     * row-arithmetic check `after − before === amount` is FALSE in raw floating point:
     * 8.000000000000002 − 7.000000000000001 ≠ 1.0000000000000002. Rounding to the kobo makes
     * it exact — 8 − 7 === 1 — which is the whole reason the classifier compares in minor
     * units. Without the rounding this row reads as a one-kobo arithmetic fault that is not
     * there; the mutation that drops `Math.round` is caught precisely here.
     */
    const rowLevel = classifyWalletBalanceDrift(
      snap(0.08, [row(1, "CREDIT", 0.01, 0.07, 0.08)]),
    );
    expect(rowLevel.drifted).toBe(false);

    // And across a continuity boundary carrying the same kind of dust.
    const chain = classifyWalletBalanceDrift(
      snap(0.08, [
        row(1, "CREDIT", 0.07, 0, 0.07),
        row(2, "CREDIT", 0.01, 0.07, 0.08),
      ]),
    );
    expect(chain.drifted).toBe(false);
  });
});
