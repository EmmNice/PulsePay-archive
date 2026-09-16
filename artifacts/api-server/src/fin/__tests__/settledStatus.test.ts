/**
 * Fin counted money that never moved.
 *
 * ## The defect
 *
 * `transactions.status` is only ever written with one of `completed`, `pending`,
 * `processing`, `failed` or `refunded`. When a bill provider declines a purchase, the
 * original debit row is NOT deleted — `psb-bills.ts` and `bills.ts` flip it to `refunded`
 * at full value and write a separate `bill_refund` credit beside it. The failed purchase
 * therefore stays in the table forever.
 *
 * Every other money surface excluded those rows. Fin excluded nothing: neither
 * `POST /api/ai/money-chat`'s window query nor `loadState` in `fin/watch.ts` selected
 * `status`, let alone filtered on it. So a ₦20,000 electricity bill the provider rejected
 * was fed to `spendByCategory`, `spendByMerchant`, `buildPeriodTotals`, `budgetProgress`
 * and `assessAffordability` as real spending — reported as ₦20,000 of electricity,
 * attributed to IKEDC, and measured against the customer's Electricity budget.
 *
 * Two consequences, both worse than an ordinary wrong number:
 *
 *   1. `/api/money/summary` filtered correctly, and both clients render its total directly
 *      above Fin's reply. The header and the assistant disagreed about the same month.
 *   2. `evaluateAlerts` runs on the same unfiltered rows, so a declined bill was enough on
 *      its own to push "you have hit your Electricity budget" — an unprompted notification
 *      about money still sitting in the wallet.
 *
 * The prompt's first constraint is that Fin never fabricates financial activity. Counting a
 * refunded purchase as spending is precisely that, and it was the default on every turn.
 *
 * ## What these tests pin
 *
 * The predicate itself, its equivalence to the four hand-copied versions it replaced (so the
 * consolidation is demonstrably behaviour-preserving on the surfaces that were already
 * right), and — by source assertion — that both Fin queries still carry the filter. The SQL
 * cannot be exercised without a database, and the whole defect was an absent predicate, so
 * its presence is the thing worth asserting.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  isSettled,
  SETTLED_TRANSACTION_STATUSES,
  SETTLED_TRANSACTION_STATUS_LIST,
  categorise,
} from "../categorise.js";

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

/**
 * Comments removed before any source assertion.
 *
 * Not defensive tidiness: an earlier round of these tests passed against prose in the very
 * docblocks that explained the fix, so the assertions were confirming that the explanation
 * existed rather than that the code did.
 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routesSource = stripComments(read("routes/routes.ts"));
const watchSource = stripComments(read("fin/watch.ts"));
const finContextSource = stripComments(read("ai/finContext.ts"));

/**
 * Slice from an anchor to the next top-level `app.` registration.
 *
 * The `cap` used to WIN over the real boundary: `next - start < cap ? next : start + cap`
 * truncated to 4,000 characters whenever the handler was longer than that — which is exactly
 * when a handler most needs covering. `/api/money/summary` outgrew it, and these assertions
 * then failed because `categorise(tx)` had fallen off the end of the window, not because
 * anything about the classification had changed.
 *
 * A window that silently shrinks its own coverage is worse than one that is merely wrong: it
 * can also stop covering an assertion without failing. So the next registration wins when it
 * exists, and the cap is only the fallback for the last handler in the file.
 */
function windowFrom(source: string, anchor: string, cap = 12_000): string {
  const start = source.indexOf(anchor);
  if (start === -1) throw new Error(`Anchor not found: ${anchor}`);
  const next = source.indexOf("\n  app.", start + anchor.length);
  return source.slice(start, next !== -1 ? next : start + cap);
}

describe("isSettled", () => {
  it("accepts the one status the current code actually writes", () => {
    expect(isSettled({ status: "completed" })).toBe(true);
  });

  it.each(["pending", "processing", "failed", "refunded"])(
    "rejects %s — the outcome is either unknown or known not to have happened",
    (status) => {
      expect(isSettled({ status })).toBe(false);
    },
  );

  it("rejects a refunded bill, which is the row that caused the defect", () => {
    // The exact shape psb-bills.ts leaves behind: the original debit, at full value.
    const declinedBill = {
      type: "electricity",
      direction: "DEBIT",
      amount: "20000.00",
      status: "refunded",
      note: "Electricity Bill (IKEDC) for Meter: 04123456789",
    };
    expect(isSettled(declinedBill)).toBe(false);
    // And it would otherwise have counted, because nothing else about it is suspect.
    expect(categorise(declinedBill).flow).toBe("out");
  });

  it("is case-insensitive and trims, because status is a free text column", () => {
    expect(isSettled({ status: "COMPLETED" })).toBe(true);
    expect(isSettled({ status: "  Completed  " })).toBe(true);
  });

  it("treats a missing status as NOT settled — an unknown outcome is not spending", () => {
    expect(isSettled({ status: null })).toBe(false);
    expect(isSettled({ status: undefined })).toBe(false);
    expect(isSettled({})).toBe(false);
    expect(isSettled({ status: "" })).toBe(false);
  });

  it("does not accept an arbitrary unknown status", () => {
    expect(isSettled({ status: "queued" })).toBe(false);
    expect(isSettled({ status: "completed_ish" })).toBe(false);
  });
});

describe("the array and the set cannot drift", () => {
  it("holds exactly the same members", () => {
    expect([...SETTLED_TRANSACTION_STATUS_LIST].sort()).toEqual(
      [...SETTLED_TRANSACTION_STATUSES].sort(),
    );
  });

  it("is non-empty — an empty list would make inArray() match nothing and zero all spending", () => {
    expect(SETTLED_TRANSACTION_STATUS_LIST.length).toBeGreaterThan(0);
  });

  it("is all lower case, since isSettled lower-cases before looking up", () => {
    for (const status of SETTLED_TRANSACTION_STATUS_LIST) {
      expect(status).toBe(status.toLowerCase());
    }
  });
});

/**
 * The consolidation replaced four hand-written status sets. Three of them were on surfaces
 * that were already behaving correctly, so the change must not alter what they accept.
 */
describe("the canonical set is a superset of every set it replaced", () => {
  const replaced: ReadonlyArray<{ where: string; statuses: readonly string[] }> = [
    {
      where: "/api/money/summary, /trends and /insights",
      statuses: ["completed", "success", "successful", "delivered"],
    },
    { where: "statements.ts SUCCESS_STATUSES", statuses: ["completed", "complete", "success", "successful", "settled"] },
    { where: "adminFinance.ts SETTLED", statuses: ["completed"] },
  ];

  it.each(replaced)("accepts everything $where accepted", ({ statuses }) => {
    for (const status of statuses) {
      expect(isSettled({ status })).toBe(true);
    }
  });

  it("rejects everything all of them rejected", () => {
    // The union of the three sets is exactly the canonical set, so nothing new is accepted
    // either — the consolidation is an identity on these surfaces, not a widening.
    const union = new Set(replaced.flatMap((r) => r.statuses));
    expect([...SETTLED_TRANSACTION_STATUSES].sort()).toEqual([...union].sort());
  });
});

/**
 * `categorise` replaced the inline `isCredit`/`isInternal` predicates in the three
 * `/api/money/*` handlers. Those produce figures a customer reads, so the replacement has to
 * agree with them on every row the current code can write.
 */
describe("categorise agrees with the inline predicates it replaced", () => {
  /** Verbatim, as they read in routes.ts before the change. */
  const inlineIsCredit = (tx: { direction?: string | null; type?: string | null }) =>
    tx.direction === "CREDIT" ||
    tx.type === "topup" ||
    tx.type === "credit" ||
    tx.type === "transfer_in";
  const inlineIsInternal = (tx: { type?: string | null }) =>
    ["card_funding", "card_withdrawal", "vault_deposit", "vault_withdrawal", "vault_maturity"].includes(
      tx.type || "",
    );

  /**
   * Every type the product writes, paired with the direction it is written with.
   *
   * `creditWallet` sets `direction: "CREDIT"` explicitly and `runningBalance` returns
   * `direction` as part of its spread, so every credit path is covered — which is why the
   * two predicates agree despite `categorise` knowing about four income types the inline
   * version did not name.
   */
  const rows: ReadonlyArray<{ type: string; direction: string }> = [
    { type: "airtime", direction: "DEBIT" },
    { type: "data", direction: "DEBIT" },
    { type: "electricity", direction: "DEBIT" },
    { type: "cable", direction: "DEBIT" },
    { type: "subscription", direction: "DEBIT" },
    { type: "transfer_out", direction: "DEBIT" },
    { type: "bank_transfer", direction: "DEBIT" },
    // Defensive mapping: nothing in the product writes a bare `transfer`. Covered because
    // the equivalence claim is about the table, not about what happens to be reachable.
    { type: "transfer", direction: "DEBIT" },
    { type: "utility_convenience_fee", direction: "DEBIT" },
    { type: "transfer_margin", direction: "DEBIT" },
    { type: "kyc_lookup_fee", direction: "DEBIT" },
    { type: "card_maintenance_fee", direction: "DEBIT" },
    { type: "card_issuance_fee", direction: "DEBIT" },
    { type: "card_failed_txn_fee", direction: "DEBIT" },
    { type: "card_fee_recovery", direction: "DEBIT" },
    { type: "card_reversal_recovery", direction: "DEBIT" },
    { type: "vault_break_penalty", direction: "DEBIT" },

    { type: "transfer_in", direction: "CREDIT" },
    { type: "funding", direction: "CREDIT" },
    { type: "topup", direction: "CREDIT" },
    { type: "credit", direction: "CREDIT" },
    /*
     * `bill_refund` and `card_issuance_refund` are DELIBERATELY absent from this equivalence
     * list — they no longer classify as the inline predicates did, and that divergence is
     * asserted on purpose in "diverges from the inline predicates for refunds" below.
     *
     * `reversal` has now JOINED them. It used to classify as `in`, matching the inline predicate,
     * and that was recorded as a known inaccuracy: a card-funding reversal reverses an `internal`
     * movement and a 9PSB payout reversal reverses a debit that never settled, so in neither case is
     * the credit income. It is now `refund`, so it diverges from `inlineIsCredit` exactly as the
     * other two do.
     */
    { type: "card_funding", direction: "DEBIT" },
    { type: "card_withdrawal", direction: "CREDIT" },
    { type: "vault_deposit", direction: "DEBIT" },
    { type: "vault_withdrawal", direction: "CREDIT" },
    { type: "vault_maturity", direction: "CREDIT" },
  ];

  it.each(rows)("$type/$direction classifies identically", (tx) => {
    const flow = categorise(tx).flow;
    expect(flow === "internal").toBe(inlineIsInternal(tx));
    if (flow !== "internal") {
      expect(flow === "in").toBe(inlineIsCredit(tx));
    }
  });

  it("covers every type the categorise table knows, so a new mapping cannot slip past this", () => {
    // Guards the list above against falling out of date: if a type is added to BY_TYPE and
    // not enumerated here, the equivalence claim quietly stops covering it.
    const source = read("fin/categorise.ts");
    const table = source.slice(
      source.indexOf("const BY_TYPE"),
      source.indexOf("export const BUDGETABLE_CATEGORIES"),
    );
    const mapped = [...table.matchAll(/^\s{2}([a-z_]+):\s*\{\s*key:/gm)].map((m) => m[1]!);
    expect(mapped.length).toBeGreaterThan(20);
    /*
     * The two refund types are covered by "diverges from the inline predicates for refunds"
     * rather than by the equivalence table, because they no longer classify the same way. Named
     * explicitly so the guard still fails on a genuinely NEW mapping — dropping them from the
     * check entirely would have been the easy way to make this test pass and would have left a
     * hole exactly where the last mapping bug lived.
     */
    const DIVERGENT_BY_DESIGN = ["bill_refund", "card_issuance_refund", "reversal"];
    const covered = new Set([...rows.map((r) => r.type), ...DIVERGENT_BY_DESIGN]);
    expect(mapped.filter((t) => !covered.has(t))).toEqual([]);
  });

  it("is strictly better on a NULL-direction row, which is the one case they differ", () => {
    /*
     * `direction` is `text("direction")` with no default and no backfill, so a historic row
     * can carry NULL. The inline test `tx.direction === "CREDIT"` then failed and a refund
     * was counted as SPENDING at full value. The correction still holds — it is just no
     * longer to `in`, because a refund is not income. Either way the inline predicate was
     * wrong and by more than this one.
     */
    const historicRefund = { type: "bill_refund", direction: null, amount: "5000.00" };
    expect(inlineIsCredit(historicRefund)).toBe(false);
    expect(categorise(historicRefund).flow).toBe("refund");
  });

  it("diverges from the inline predicates for refunds, deliberately", () => {
    /*
     * The equivalence above is a claim about a consolidation, and this is the one place it is
     * intentionally broken.
     *
     * The inline predicates — and `categorise` until now — classified a refund as `in`. That is
     * what made a ₦2,000 card fee, charged and then refunded, appear twice on one screen:
     * ₦2,000 under "Fees and charges" as money spent, and ₦2,000 under "Money in" as money
     * earned. Net change came out right because the two errors cancelled, which is precisely
     * why nobody caught it — every total a developer would check agreed while both rows lied.
     *
     * A refund is now its own flow, and the endpoint subtracts it from the category that holds
     * the charge. `inlineIsCredit` still returns true for these rows, and that is the whole
     * point of asserting both here: the old rule is recorded alongside why it was abandoned.
     */
    const cardFeeRefund = { type: "card_issuance_refund", direction: "CREDIT", amount: "2000.00" };
    expect(inlineIsCredit(cardFeeRefund)).toBe(true);
    expect(categorise(cardFeeRefund).flow).toBe("refund");
    expect(categorise(cardFeeRefund).offsets).toBe("fees");

    const billRefund = { type: "bill_refund", direction: "CREDIT", amount: "5000.00" };
    expect(inlineIsCredit(billRefund)).toBe(true);
    expect(categorise(billRefund).flow).toBe("refund");
    // Nothing to subtract from: the failed bill's debit is already excluded as `refunded`.
    expect(categorise(billRefund).offsets).toBeFalsy();

    /*
     * `reversal` is the third, and the most recent to move. It classified as `in` for as long as it
     * was impossible to say from the code whether the debit it reverses stays settled. That is now
     * settled for both writers — a card-funding reversal reverses an `internal` movement, and a
     * 9PSB payout reversal reverses a debit that is `failed` or `pending` — so in neither case is
     * there income, and in neither case is there a category to subtract from.
     */
    const reversal = { type: "reversal", direction: "CREDIT", amount: "2000.00" };
    expect(inlineIsCredit(reversal)).toBe(true);
    expect(categorise(reversal).flow).toBe("refund");
    expect(categorise(reversal).offsets).toBeFalsy();
  });
});

describe("both halves of Fin filter on settled status", () => {
  it("the money-chat window query carries the predicate", () => {
    const query = windowFrom(routesSource, "const recentTxs = await db", 1200);
    expect(query).toContain("inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST)");
  });

  it("the hourly watch's loadState carries the same predicate", () => {
    expect(watchSource).toContain(
      "inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST)",
    );
  });

  it("neither builds its own status list", () => {
    // The literal that was hand-copied into four places. It must not come back.
    for (const source of [routesSource, watchSource]) {
      expect(source).not.toContain('"successful", "delivered"');
      expect(source).not.toContain('"success", "successful"');
    }
  });
});

describe("the three /api/money handlers use the shared classification", () => {
  const handlers = [
    'app.get("/api/money/summary"',
    'app.get("/api/money/trends"',
    'app.get("/api/money/insights"',
  ];

  it.each(handlers)("%s no longer hand-rolls isInternal", (anchor) => {
    const body = windowFrom(routesSource, anchor);
    expect(body).not.toContain('"card_funding", "card_withdrawal"');
    /*
     * Either shape counts, because `/summary` went one step further than this test was
     * written to describe.
     *
     * It used to classify row by row here — `isSettled(tx)`, `categorise(tx)`, and ~50 lines
     * of netting rules — which was the correct behaviour and the ONLY correct copy of it.
     * Fin's own context had a second copy that booked refund credits as expenses, so the two
     * disagreed on the same screen: the header said ₦13,866.00 and Fin said ₦27,621.00.
     *
     * Those rules now live in `netMoneyFlow`, which both callers use, so `/summary` no longer
     * mentions `categorise` at all. That satisfies what this test is actually protecting —
     * no handler carries its own idea of what a category or a settled row is — more strongly
     * than the original wording did.
     */
    const usesSharedClassifier =
      body.includes("netMoneyFlow(") ||
      (body.includes("categorise(tx)") && body.includes("isSettled(tx)"));
    expect(usesSharedClassifier).toBe(true);
  });

  it("/summary and Fin cannot disagree about what 'spent' means", () => {
    /*
     * The defect the customer actually reported: two figures for the same day, six millimetres
     * apart on one screen, both computed from the same rows.
     *
     * Asserted as a shared CALL rather than as matching arithmetic, because matching
     * arithmetic is what failed. Two correct-looking loops in two files is the shape of the
     * bug; one function with two callers is the fix, and this test fails if either caller
     * grows its own loop again.
     */
    expect(windowFrom(routesSource, 'app.get("/api/money/summary"')).toContain("netMoneyFlow(");
    expect(finContextSource).toContain("netMoneyFlow(");
    // And the totals must not be re-derived beside the shared call.
    expect(finContextSource).not.toMatch(/totalExpenses \+=/);
  });

  it("no handler groups spending by the raw transactions.type any more", () => {
    /*
     * The bug categorise.ts was written to fix: grouping on the column value put
     * `utility_convenience_fee` in front of a customer as though it were a phrase. Both
     * `/summary` and `/insights` still did it, with a `.replace(/[_-]+/g, " ")` in place of
     * a label, on the same screen where Fin used the real category names.
     */
    for (const anchor of handlers) {
      const body = windowFrom(routesSource, anchor);
      expect(body).not.toContain('tx.type || "other"');
      expect(body).not.toMatch(/replace\(\/\[_-\]\+\/g/);
    }
  });

  it("/summary labels categories through categoryLabel", () => {
    // The argument moved from a loop variable to the shared row's key when the netting was
    // extracted; what matters is that the label comes from the shared table and never from a
    // `replace(/_/g, " ")` on a column value.
    expect(windowFrom(routesSource, 'app.get("/api/money/summary"')).toMatch(
      /label: categoryLabel\(/,
    );
  });

  it("/insights reuses the shared spike threshold instead of accumulating a total it never reads", () => {
    const body = windowFrom(routesSource, 'app.get("/api/money/insights"');
    expect(body).toContain("categorySpikes(");
    // `lastMonthCategories` was written on every iteration and read nowhere.
    expect(body).toContain("lastMonthCategories)");
  });
});
