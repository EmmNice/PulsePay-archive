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

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routesSource = stripComments(read("routes/routes.ts"));
const watchSource = stripComments(read("fin/watch.ts"));
const finContextSource = stripComments(read("ai/finContext.ts"));
const dataAccessSource = stripComments(read("fin/dataAccess.ts"));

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
    const declinedBill = {
      type: "electricity",
      direction: "DEBIT",
      amount: "20000.00",
      status: "refunded",
      note: "Electricity Bill (IKEDC) for Meter: 04123456789",
    };
    expect(isSettled(declinedBill)).toBe(false);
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
    const union = new Set(replaced.flatMap((r) => r.statuses));
    expect([...SETTLED_TRANSACTION_STATUSES].sort()).toEqual([...union].sort());
  });
});

describe("categorise agrees with the inline predicates it replaced", () => {
  const inlineIsCredit = (tx: { direction?: string | null; type?: string | null }) =>
    tx.direction === "CREDIT" ||
    tx.type === "topup" ||
    tx.type === "credit" ||
    tx.type === "transfer_in";
  const inlineIsInternal = (tx: { type?: string | null }) =>
    ["card_funding", "card_withdrawal", "vault_deposit", "vault_withdrawal", "vault_maturity"].includes(
      tx.type || "",
    );

  const rows: ReadonlyArray<{ type: string; direction: string }> = [
    { type: "airtime", direction: "DEBIT" },
    { type: "data", direction: "DEBIT" },
    { type: "electricity", direction: "DEBIT" },
    { type: "cable", direction: "DEBIT" },
    { type: "subscription", direction: "DEBIT" },
    { type: "transfer_out", direction: "DEBIT" },
    { type: "bank_transfer", direction: "DEBIT" },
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
    const source = read("fin/categorise.ts");
    const table = source.slice(
      source.indexOf("const BY_TYPE"),
      source.indexOf("export const BUDGETABLE_CATEGORIES"),
    );
    const mapped = [...table.matchAll(/^\s{2}([a-z_]+):\s*\{\s*key:/gm)].map((m) => m[1]!);
    expect(mapped.length).toBeGreaterThan(20);
    const DIVERGENT_BY_DESIGN = ["bill_refund", "card_issuance_refund", "reversal"];
    const covered = new Set([...rows.map((r) => r.type), ...DIVERGENT_BY_DESIGN]);
    expect(mapped.filter((t) => !covered.has(t))).toEqual([]);
  });

  it("is strictly better on a NULL-direction row, which is the one case they differ", () => {
    const historicRefund = { type: "bill_refund", direction: null, amount: "5000.00" };
    expect(inlineIsCredit(historicRefund)).toBe(false);
    expect(categorise(historicRefund).flow).toBe("refund");
  });

  it("diverges from the inline predicates for refunds, deliberately", () => {
    const cardFeeRefund = { type: "card_issuance_refund", direction: "CREDIT", amount: "2000.00" };
    expect(inlineIsCredit(cardFeeRefund)).toBe(true);
    expect(categorise(cardFeeRefund).flow).toBe("refund");
    expect(categorise(cardFeeRefund).offsets).toBe("fees");

    const billRefund = { type: "bill_refund", direction: "CREDIT", amount: "5000.00" };
    expect(inlineIsCredit(billRefund)).toBe(true);
    expect(categorise(billRefund).flow).toBe("refund");
    expect(categorise(billRefund).offsets).toBeFalsy();

    const reversal = { type: "reversal", direction: "CREDIT", amount: "2000.00" };
    expect(inlineIsCredit(reversal)).toBe(true);
    expect(categorise(reversal).flow).toBe("refund");
    expect(categorise(reversal).offsets).toBeFalsy();
  });
});

describe("both halves of Fin filter on settled status", () => {
  // The money-chat ledger read moved into fin/dataAccess.ts so that every Fin read is scoped and
  // narrowed in one place. The predicate still has to be on it — that is what this asserts — but
  // the anchor is the accessor now rather than an inline query in the route.
  it("the money-chat ledger read carries the predicate", () => {
    const query = windowFrom(dataAccessSource, "export async function getTransactionHistory", 2000);
    expect(query).toContain("inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST)");
  });

  it("the route reads the ledger only through that accessor", () => {
    const handler = windowFrom(routesSource, 'app.post("/api/ai/money-chat"', 12_000);
    expect(handler).toContain("getTransactionHistory(scope,");
    // No ad-hoc ledger query may reappear inside the handler.
    expect(handler).not.toMatch(/\.from\(transactions\)/);
  });

  it("the hourly watch's loadState carries the same predicate", () => {
    expect(watchSource).toContain(
      "inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST)",
    );
  });

  it("none of them builds its own status list", () => {
    for (const source of [routesSource, watchSource, dataAccessSource]) {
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
    const usesSharedClassifier =
      body.includes("netMoneyFlow(") ||
      (body.includes("categorise(tx)") && body.includes("isSettled(tx)"));
    expect(usesSharedClassifier).toBe(true);
  });

  it("/summary and Fin cannot disagree about what 'spent' means", () => {
    expect(windowFrom(routesSource, 'app.get("/api/money/summary"')).toContain("netMoneyFlow(");
    expect(finContextSource).toContain("netMoneyFlow(");
    expect(finContextSource).not.toMatch(/totalExpenses \+=/);
  });

  it("no handler groups spending by the raw transactions.type any more", () => {
    for (const anchor of handlers) {
      const body = windowFrom(routesSource, anchor);
      expect(body).not.toContain('tx.type || "other"');
      expect(body).not.toMatch(/replace\(\/\[_-\]\+\/g/);
    }
  });

  it("/summary labels categories through categoryLabel", () => {
    expect(windowFrom(routesSource, 'app.get("/api/money/summary"')).toMatch(
      /label: categoryLabel\(/,
    );
  });

  it("/insights reuses the shared spike threshold instead of accumulating a total it never reads", () => {
    const body = windowFrom(routesSource, 'app.get("/api/money/insights"');
    expect(body).toContain("categorySpikes(");
    expect(body).toContain("lastMonthCategories)");
  });
});
