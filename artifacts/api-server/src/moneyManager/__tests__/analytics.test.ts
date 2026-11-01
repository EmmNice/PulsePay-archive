import { describe, it, expect } from "vitest";

import { netMoneyFlow } from "../../fin/categorise";
import { buildAnalytics, drillDown, matchesCustomCategory, parseMatchTerms, type LedgerRow } from "../analytics";
import { buildInsights, categoryRises, unusualExpenses } from "../insights";

const lagos = (iso: string) => new Date(Date.parse(`${iso}+01:00`));
let nextId = 1;
const tx = (over: Partial<LedgerRow> & { type: string; amount: number; at: string }): LedgerRow => ({
  id: nextId++,
  status: "completed",
  note: null,
  direction: null,
  payee: null,
  ...over,
  createdAt: lagos(over.at),
});

const october = [
  tx({ type: "transfer_in", amount: 300_000, at: "2026-10-25T09:00:00", payee: "ACME LTD" }),
  tx({ type: "airtime", amount: 2_000, at: "2026-10-03T12:00:00", note: "Airtime top-up (MTN)" }),
  tx({ type: "transfer_out", amount: 40_000, at: "2026-10-05T12:00:00", payee: "Shoprite Lekki" }),
  tx({ type: "transfer_out", amount: 15_000, at: "2026-10-26T12:00:00", payee: "Chicken Republic" }),
  tx({ type: "vault_deposit", amount: 50_000, at: "2026-10-25T10:00:00" }),
  tx({ type: "electricity", amount: 10_000, at: "2026-10-12T12:00:00" }),
  tx({ type: "airtime", amount: 1_000, at: "2026-10-14T12:00:00", status: "failed" }),
];

const range = { from: lagos("2026-10-01T00:00:00"), until: lagos("2026-11-01T00:00:00") };

describe("spending analytics", () => {
  const a = buildAnalytics({ rows: october, customCategories: [], ...range });

  it("agrees with the Money tab: same totals, own-account moves left out", () => {
    const money = netMoneyFlow(october);
    expect(a.totals.moneyIn).toBe(money.moneyIn);
    expect(a.totals.moneyOut).toBe(money.moneyOut);
    expect(a.totals.moneyOut).toBe(67_000);
    expect(a.totals.net).toBe(233_000);
  });

  it("charts every day of the range, and the days add up to the totals", () => {
    expect(a.granularity).toBe("day");
    expect(a.series).toHaveLength(31);
    expect(a.series[0]!.key).toBe("2026-10-01");
    expect(a.series.reduce((s, p) => s + p.moneyOut, 0)).toBe(67_000);
    expect(a.series.at(-1)!.cumulative).toBe(233_000);
    expect(a.series.find((p) => p.key === "2026-10-25")).toMatchObject({ moneyIn: 300_000, moneyOut: 0 });
  });

  it("groups by month over longer ranges", () => {
    const long = buildAnalytics({ rows: october, customCategories: [], from: lagos("2026-06-01T00:00:00"), until: range.until });
    expect(long.granularity).toBe("month");
    expect(long.series.map((p) => p.key)).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10"]);
  });

  it("breaks spending into categories with their share", () => {
    expect(a.categories[0]).toMatchObject({ key: "transfers", total: 55_000 });
    expect(a.categories.reduce((s, c) => s + c.total, 0)).toBe(67_000);
    expect(Math.round(a.categories.reduce((s, c) => s + c.share, 0))).toBe(100);
  });

  it("matches the customer's own categories on the payee or narration", () => {
    const food = { id: 3, name: "Food", matchTerms: ["shoprite", "chicken republic"], monthlyLimit: 50_000 };
    const withCustom = buildAnalytics({ rows: october, customCategories: [food], ...range });
    expect(withCustom.customCategories[0]).toMatchObject({ name: "Food", spent: 55_000, count: 2, limit: 50_000 });
    expect(matchesCustomCategory(october[0]!, food)).toBe(false);
    expect(parseMatchTerms("shoprite, , a, spar ")).toEqual(["shoprite", "spar"]);
  });

  it("drills into the transactions behind a category, a day, or a custom category", () => {
    const transfers = drillDown({ rows: october, customCategories: [], ...range, category: "transfers" });
    expect(transfers.map((r) => r.amount)).toEqual([15_000, 40_000]);
    const day = drillDown({ rows: october, customCategories: [], ...range, bucket: "2026-10-25" });
    expect(day).toHaveLength(1);
    expect(day[0]).toMatchObject({ direction: "in", amount: 300_000 });
    const food = drillDown({
      rows: october,
      customCategories: [{ id: 3, name: "Food", matchTerms: ["shoprite"], monthlyLimit: null }],
      ...range,
      category: "custom:3",
    });
    expect(food.map((r) => r.payee)).toEqual(["Shoprite Lekki"]);
  });

  it("lists the biggest payees", () => {
    expect(a.topPayees[0]).toMatchObject({ name: "Shoprite Lekki", total: 40_000 });
  });
});

describe("insights", () => {
  const now = lagos("2026-11-10T12:00:00");

  it("spots a payment far above what is usual for that category", () => {
    const rows = [
      tx({ type: "transfer_out", amount: 8_000, at: "2026-09-01T10:00:00" }),
      tx({ type: "transfer_out", amount: 10_000, at: "2026-09-15T10:00:00" }),
      tx({ type: "transfer_out", amount: 9_000, at: "2026-10-01T10:00:00" }),
      tx({ type: "transfer_out", amount: 60_000, at: "2026-11-05T10:00:00", payee: "Ade Motors" }),
    ];
    const found = unusualExpenses(rows, now);
    expect(found).toHaveLength(1);
    expect(found[0]!.body).toContain("₦60,000 to Ade Motors");
  });

  it("does not call something unusual without enough history", () => {
    const rows = [tx({ type: "transfer_out", amount: 60_000, at: "2026-11-05T10:00:00" })];
    expect(unusualExpenses(rows, now)).toEqual([]);
  });

  it("notices a category that rose last month", () => {
    const rows = [
      tx({ type: "data", amount: 10_000, at: "2026-09-10T10:00:00" }),
      tx({ type: "data", amount: 22_000, at: "2026-10-10T10:00:00" }),
    ];
    const found = categoryRises(rows, now);
    expect(found[0]).toMatchObject({ kind: "category_up", amount: 12_000, category: "data" });
  });

  it("reports budgets, and suggests saving when there was money left over", () => {
    const rows = [
      tx({ type: "transfer_in", amount: 200_000, at: "2026-10-25T10:00:00" }),
      tx({ type: "transfer_out", amount: 50_000, at: "2026-10-26T10:00:00" }),
    ];
    const insights = buildInsights({
      rows,
      now,
      hasAutomaticSaving: false,
      budgets: [{ key: "data", label: "Data", limit: 10_000, spent: 12_500, state: "over" }],
    });
    expect(insights[0]).toMatchObject({ kind: "over_budget", amount: 2_500 });
    expect(insights.find((i) => i.kind === "save_opportunity")).toMatchObject({ amount: 30_000 });
    expect(buildInsights({ rows, now, hasAutomaticSaving: true, budgets: [] }).some((i) => i.kind === "save_opportunity")).toBe(false);
  });
});
