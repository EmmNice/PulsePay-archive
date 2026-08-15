/**
 * Two customer-visible defects, pinned.
 *
 * 1. Fin had no clock. Asked "how much did I spend this week?" it answered
 *    "I don't know today's exact date, so I can't precisely define 'this week'" —
 *    while the UI offered that exact question as a suggested prompt.
 * 2. The data catalogue was invented in the browser. Five stale MTN bundles with
 *    locally-made-up ids that could never resolve at 9PSB, the web client omitted
 *    the required `amount` so every purchase failed validation, and the server
 *    debited whatever amount it was told.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

// ───────────────────────────────────────────────────────────────────────────────
// Fin's calendar
// ───────────────────────────────────────────────────────────────────────────────

const {
  startOfLagosDay,
  startOfLagosWeek,
  startOfLagosMonth,
  startOfPreviousLagosMonth,
  lagosDateString,
  lagosHumanTimestamp,
  lagosMonthName,
  namedPeriods,
} = await import("../ai/finPeriods.js");

describe("Lagos calendar", () => {
  it("puts a late-evening UTC instant on the correct Lagos day", () => {
    // 2026-08-15T23:30Z is already 00:30 on the 16th in Lagos (UTC+1). Getting
    // this wrong moves a transaction into the wrong day, and then the wrong week.
    expect(lagosDateString(new Date("2026-08-15T23:30:00Z"))).toBe("2026-08-16");
    expect(lagosDateString(new Date("2026-08-15T22:30:00Z"))).toBe("2026-08-15");
  });

  it("starts the week on Monday", () => {
    // 2026-08-15 is a Saturday; its ISO week began Monday the 10th.
    const week = startOfLagosWeek(new Date("2026-08-15T09:00:00Z"));
    expect(lagosDateString(week)).toBe("2026-08-10");
  });

  it("keeps Sunday in the week that began the preceding Monday", () => {
    // A Sunday-start week would silently move this into the NEXT week's total.
    const sunday = new Date("2026-08-16T12:00:00Z");
    expect(lagosDateString(startOfLagosWeek(sunday))).toBe("2026-08-10");
  });

  it("starts a Monday's own week on that Monday", () => {
    const monday = new Date("2026-08-10T06:00:00Z");
    expect(lagosDateString(startOfLagosWeek(monday))).toBe("2026-08-10");
  });

  it("finds the start of this month and the previous one", () => {
    const now = new Date("2026-08-15T09:00:00Z");
    expect(lagosDateString(startOfLagosMonth(now))).toBe("2026-08-01");
    expect(lagosDateString(startOfPreviousLagosMonth(now))).toBe("2026-07-01");
  });

  it("rolls the previous month back across a year boundary", () => {
    const jan = new Date("2026-01-09T09:00:00Z");
    expect(lagosDateString(startOfPreviousLagosMonth(jan))).toBe("2025-12-01");
  });

  it("names the day and time in words Fin can quote", () => {
    const stamp = lagosHumanTimestamp(new Date("2026-08-15T08:12:00Z"));
    // The whole point: Fin must be able to say what day it is.
    expect(stamp).toContain("Saturday");
    expect(stamp).toContain("15 August 2026");
    expect(stamp).toContain("09:12");
    expect(stamp).toContain("WAT");
  });

  it("names months for period labels", () => {
    expect(lagosMonthName(new Date("2026-07-02T00:00:00Z"))).toBe("July 2026");
  });

  it("returns half-open, non-overlapping named periods", () => {
    const p = namedPeriods(new Date("2026-08-15T09:00:00Z"));
    expect(p.thisWeek.from.getTime()).toBe(startOfLagosWeek(p.now).getTime());
    // Last week ends exactly where this week begins — no gap, no double count.
    expect(p.lastWeek.to.getTime()).toBe(p.thisWeek.from.getTime());
    expect(p.lastMonth.to.getTime()).toBe(p.thisMonth.from.getTime());
    expect(p.today.from.getTime()).toBeGreaterThanOrEqual(p.thisWeek.from.getTime());
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// Fin's context now carries the clock and pre-computed totals
// ───────────────────────────────────────────────────────────────────────────────

const { buildFinancialContext } = await import("../ai/finContext.js");
const { buildFinSystemPrompt } = await import("../ai/prompts/fin.js");

const NOW = new Date("2026-08-15T09:00:00Z"); // Saturday

function tx(date: string, amount: number, over: Record<string, unknown> = {}) {
  return { amount: String(amount), type: "transfer_out", status: "completed", createdAt: new Date(date), ...over };
}

describe("Fin knows what day it is", () => {
  const ctx = buildFinancialContext({
    balance: "500.00",
    periodLabel: "July 2026 to date",
    now: NOW,
    transactions: [
      tx("2026-08-14T10:00:00Z", 2000), // this week
      tx("2026-08-11T10:00:00Z", 500), // this week
      tx("2026-08-05T10:00:00Z", 1500), // this month, last week-ish
      tx("2026-07-20T10:00:00Z", 3000), // last month
      tx("2026-08-13T10:00:00Z", 10000, { type: "topup", direction: "CREDIT" }), // income
    ],
  });

  it("reports the current date on the context", () => {
    expect(ctx.asOf.date).toBe("2026-08-15");
    expect(ctx.asOf.human).toContain("Saturday");
  });

  it("computes this week's spend exactly, rather than leaving it to the model", () => {
    const thisWeek = ctx.periods.find((p) => p.label === "this week")!;
    // Monday 10th onwards: 2000 + 500. The 5th is outside it.
    expect(thisWeek.expenses).toBe(2500);
  });

  it("computes last month separately from this month", () => {
    const lastMonth = ctx.periods.find((p) => p.label.startsWith("last month"))!;
    const thisMonth = ctx.periods.find((p) => p.label.startsWith("this month"))!;
    expect(lastMonth.expenses).toBe(3000);
    expect(thisMonth.expenses).toBe(4000); // 2000 + 500 + 1500
  });

  it("counts credits as income, not spend", () => {
    const thisMonth = ctx.periods.find((p) => p.label.startsWith("this month"))!;
    expect(thisMonth.income).toBe(10000);
  });

  it("marks in-progress periods so a comparison cannot be made carelessly", () => {
    // Otherwise Fin reports a fall in spending on the 2nd of every month.
    expect(ctx.periods.find((p) => p.label === "this week")!.complete).toBe(false);
    expect(ctx.periods.find((p) => p.label.startsWith("this month"))!.complete).toBe(false);
    expect(ctx.periods.find((p) => p.label === "last week")!.complete).toBe(true);
    expect(ctx.periods.find((p) => p.label.startsWith("last month"))!.complete).toBe(true);
  });

  it("excludes internal movements from period spend", () => {
    const moved = buildFinancialContext({
      balance: "0",
      periodLabel: "x",
      now: NOW,
      transactions: [tx("2026-08-14T10:00:00Z", 5000, { type: "card_funding" })],
    });
    // Funding a card is not spending — the money is still the customer's.
    expect(moved.periods.find((p) => p.label === "this week")!.expenses).toBe(0);
  });

  it("puts the date in the prompt and forbids claiming otherwise", () => {
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("## RIGHT NOW");
    expect(prompt).toContain("2026-08-15");
    expect(prompt).toContain("Saturday");
    expect(prompt).toMatch(/Never tell the customer you do not know the date/);
    // And the pre-computed table it should read from.
    expect(prompt).toContain("## SPENDING BY PERIOD");
    expect(prompt).toContain("this week");
    expect(prompt).toContain("STILL IN PROGRESS");
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// The data catalogue
// ───────────────────────────────────────────────────────────────────────────────

let vasEnabled = true;
let plansResponse: any[] = [];
let plansThrows = false;

vi.mock("../psb-vas.js", () => ({
  get psbVasEnabled() {
    return vasEnabled;
  },
  getPhoneNetwork: async () => "MTN",
  getDataPlans: async () => {
    if (plansThrows) throw new Error("VAS 503");
    return plansResponse;
  },
}));

const { getDataPlanCatalogue, resolveDataPlan, classifyCadence, resetDataPlanCache } =
  await import("../dataPlans.js");

beforeEach(() => {
  vasEnabled = true;
  plansThrows = false;
  plansResponse = [
    { productId: "MTN-1D-1GB", amount: "500", dataBundle: "1GB", validity: "1 Day" },
    { productId: "MTN-7D-3GB", amount: "1500", dataBundle: "3GB", validity: "7 Days" },
    { productId: "MTN-30D-10GB", amount: "4500", dataBundle: "10GB", validity: "30 Days" },
    { productId: "MTN-90D-60GB", amount: "20000", dataBundle: "60GB", validity: "90 Days" },
  ];
  resetDataPlanCache();
});

describe("data plan cadence", () => {
  it("groups by how long the bundle lasts", () => {
    expect(classifyCadence("1 Day")).toBe("daily");
    expect(classifyCadence("2 days")).toBe("daily");
    expect(classifyCadence("7 Days")).toBe("weekly");
    expect(classifyCadence("1 Week")).toBe("weekly");
    expect(classifyCadence("30 Days")).toBe("monthly");
    expect(classifyCadence("1 Month")).toBe("monthly");
    expect(classifyCadence("90 Days")).toBe("extended");
    expect(classifyCadence("1 Year")).toBe("extended");
  });

  it("does not crash on a shape the provider invents", () => {
    expect(classifyCadence("")).toBe("monthly");
    expect(classifyCadence("unlimited")).toBe("monthly");
  });
});

describe("data plan catalogue", () => {
  it("returns the provider's own plan ids, not invented ones", async () => {
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.available).toBe(true);
    // "mtn-3" could never have resolved at 9PSB.
    expect(c.plans.map((p) => p.planId)).toContain("MTN-30D-10GB");
    expect(c.plans.every((p) => !/^mtn-\d$/.test(p.planId))).toBe(true);
  });

  it("groups and orders cheapest-first within each cadence", async () => {
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.plans[0].cadence).toBe("daily");
    expect(c.plans[c.plans.length - 1].cadence).toBe("extended");
  });

  it("says so honestly when the provider is not configured", async () => {
    vasEnabled = false;
    const c = await getDataPlanCatalogue("08031234567");
    // Falling back to a stale hardcoded list is how a customer gets debited for a
    // bundle that never arrives.
    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
    expect(c.reason).toMatch(/not configured/i);
  });

  it("says so honestly when the provider call fails", async () => {
    plansThrows = true;
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
  });

  it("drops rows with no usable price rather than showing ₦0", async () => {
    plansResponse = [
      { productId: "OK", amount: "500", dataBundle: "1GB", validity: "1 Day" },
      { productId: "BAD", amount: "", dataBundle: "2GB", validity: "1 Day" },
      { productId: "", amount: "500", dataBundle: "3GB", validity: "1 Day" },
    ];
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.plans.map((p) => p.planId)).toEqual(["OK"]);
  });
});

describe("purchase pricing is server-derived", () => {
  it("returns the provider's price for a valid plan", async () => {
    const r = await resolveDataPlan("08031234567", "MTN-30D-10GB");
    expect("plan" in r).toBe(true);
    if (!("plan" in r)) return;
    // The client used to send this figure. It could send any figure.
    expect(r.plan.price).toBe(4500);
  });

  it("REFUSES a plan id that is not in the catalogue", async () => {
    const r = await resolveDataPlan("08031234567", "mtn-5");
    expect("error" in r).toBe(true);
  });

  it("refuses when the catalogue is unavailable, rather than trusting the client", async () => {
    vasEnabled = false;
    const r = await resolveDataPlan("08031234567", "MTN-30D-10GB");
    expect("error" in r).toBe(true);
  });
});
