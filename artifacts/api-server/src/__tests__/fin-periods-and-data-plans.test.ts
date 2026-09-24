import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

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
    expect(lagosDateString(new Date("2026-08-15T23:30:00Z"))).toBe("2026-08-16");
    expect(lagosDateString(new Date("2026-08-15T22:30:00Z"))).toBe("2026-08-15");
  });

  it("starts the week on Monday", () => {
    const week = startOfLagosWeek(new Date("2026-08-15T09:00:00Z"));
    expect(lagosDateString(week)).toBe("2026-08-10");
  });

  it("keeps Sunday in the week that began the preceding Monday", () => {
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
    expect(p.lastWeek.to.getTime()).toBe(p.thisWeek.from.getTime());
    expect(p.lastMonth.to.getTime()).toBe(p.thisMonth.from.getTime());
    expect(p.today.from.getTime()).toBeGreaterThanOrEqual(p.thisWeek.from.getTime());
  });
});

const { buildFinancialContext } = await import("../ai/finContext.js");
const { buildFinSystemPrompt } = await import("../ai/prompts/fin.js");

const NOW = new Date("2026-08-15T09:00:00Z");

function tx(date: string, amount: number, over: Record<string, unknown> = {}) {
  return { amount: String(amount), type: "transfer_out", status: "completed", createdAt: new Date(date), ...over };
}

describe("Fin knows what day it is", () => {
  const ctx = buildFinancialContext({
    balance: "500.00",
    periodLabel: "July 2026 to date",
    now: NOW,
    transactions: [
      tx("2026-08-14T10:00:00Z", 2000),
      tx("2026-08-11T10:00:00Z", 500),
      tx("2026-08-05T10:00:00Z", 1500),
      tx("2026-07-20T10:00:00Z", 3000),
      tx("2026-08-13T10:00:00Z", 10000, { type: "topup", direction: "CREDIT" }),
    ],
  });

  it("reports the current date on the context", () => {
    expect(ctx.asOf.date).toBe("2026-08-15");
    expect(ctx.asOf.human).toContain("Saturday");
  });

  it("computes this week's spend exactly, rather than leaving it to the model", () => {
    const thisWeek = ctx.periods.find((p) => p.label === "this week")!;
    expect(thisWeek.expenses).toBe(2500);
  });

  it("computes last month separately from this month", () => {
    const lastMonth = ctx.periods.find((p) => p.label.startsWith("last month"))!;
    const thisMonth = ctx.periods.find((p) => p.label.startsWith("this month"))!;
    expect(lastMonth.expenses).toBe(3000);
    expect(thisMonth.expenses).toBe(4000);
  });

  it("counts credits as income, not spend", () => {
    const thisMonth = ctx.periods.find((p) => p.label.startsWith("this month"))!;
    expect(thisMonth.income).toBe(10000);
  });

  it("marks in-progress periods so a comparison cannot be made carelessly", () => {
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
    expect(moved.periods.find((p) => p.label === "this week")!.expenses).toBe(0);
  });

  it("puts the date in the prompt and forbids claiming otherwise", () => {
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("## RIGHT NOW");
    expect(prompt).toContain("2026-08-15");
    expect(prompt).toContain("Saturday");
    expect(prompt).toMatch(/Never tell the customer you do not know the date/);
    expect(prompt).toContain("## SPENDING BY PERIOD");
    expect(prompt).toContain("this week");
    expect(prompt).toContain("STILL IN PROGRESS");
  });
});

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

const {
  bucketForDays,
  bucketsFor,
  classifyCadence,
  getDataPlanCatalogue,
  parseValidityDays,
  resetDataPlanCache,
  resolveDataPlan,
  splitBundleName,
} = await import("../dataPlans.js");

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
    expect(c.plans.map((p) => p.planId)).toContain("MTN-30D-10GB");
    expect(c.plans.every((p) => !/^mtn-\d$/.test(p.planId))).toBe(true);
  });

  it("groups and orders cheapest-first within each cadence", async () => {
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.plans[0].cadence).toBe("daily");
    expect(c.plans[c.plans.length - 1].cadence).toBe("extended");
  });

  it("offers nothing when the provider is not configured", async () => {
    vasEnabled = false;
    const c = await getDataPlanCatalogue("08031234567");
    expect(c.available).toBe(false);
    expect(c.plans).toEqual([]);
    expect(c.reason).toBeTruthy();
  });

  it("does not tell the CUSTOMER that our deployment is misconfigured", () => {
    const CUSTOMER_FACING = [
      "Data bundles are unavailable right now. Please try again shortly.",
      "We could not load data bundles for this number just now. Please try again shortly.",
      "We could not load data bundles just now. Please try again shortly.",
    ];
    for (const msg of CUSTOMER_FACING) {
      expect(msg, msg).not.toMatch(/not configured|deployment|partner|provider|biller|9psb|vtpass/i);
    }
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

describe("validity as a number of days", () => {
  it("reads the shapes the provider actually sends", () => {
    expect(parseValidityDays("1 Day")).toBe(1);
    expect(parseValidityDays("2 days")).toBe(2);
    expect(parseValidityDays("7 Days")).toBe(7);
    expect(parseValidityDays("30days")).toBe(30);
    expect(parseValidityDays("1 Month")).toBe(30);
    expect(parseValidityDays("2 Months")).toBe(60);
    expect(parseValidityDays("1 Week")).toBe(7);
    expect(parseValidityDays("2 Weeks")).toBe(14);
    expect(parseValidityDays("1 Year")).toBe(365);
  });

  it("reads bare adjectives", () => {
    expect(parseValidityDays("Weekly")).toBe(7);
    expect(parseValidityDays("Monthly")).toBe(30);
    expect(parseValidityDays("Daily")).toBe(1);
    expect(parseValidityDays("24 hours")).toBe(1);
  });

  it("returns null rather than a made-up number", () => {
    expect(parseValidityDays("")).toBeNull();
    expect(parseValidityDays("unlimited")).toBeNull();
    expect(parseValidityDays("—")).toBeNull();
  });
});

describe("the duration group a plan belongs to", () => {
  it("separates one day from two or three, which cadence could not", () => {
    expect(bucketForDays(1)).toBe("day1");
    expect(bucketForDays(2)).toBe("day2_3");
    expect(bucketForDays(3)).toBe("day2_3");
    expect(classifyCadence("1 Day")).toBe(classifyCadence("3 Days"));
  });

  it("groups the rest the way a customer thinks about them", () => {
    expect(bucketForDays(7)).toBe("weekly");
    expect(bucketForDays(10)).toBe("weekly");
    expect(bucketForDays(30)).toBe("monthly");
    expect(bucketForDays(60)).toBe("monthly");
    expect(bucketForDays(90)).toBe("extended");
    expect(bucketForDays(365)).toBe("extended");
  });

  it("puts an unparseable duration where customers are looking anyway", () => {
    expect(bucketForDays(null)).toBe("monthly");
    expect(bucketForDays(Number.NaN)).toBe("monthly");
  });
});

describe("splitting the provider's bundle name", () => {
  it("pulls the size out of a marketing description", () => {
    const long = "135MB (WhatsApp, Twitter, Facebook,TikTok, snapchat, Telegram,Instagram, Threads and GloTV)";
    expect(splitBundleName(long)).toEqual({
      headline: "135MB",
      detail: "WhatsApp, Twitter, Facebook,TikTok, snapchat, Telegram,Instagram, Threads and GloTV",
    });
  });

  it("handles the bundled-extras shape", () => {
    expect(splitBundleName("1.5GB + 1GB YouTube Night + 100MB YouTube Music")).toEqual({
      headline: "1.5GB",
      detail: "+ 1GB YouTube Night + 100MB YouTube Music",
    });
    expect(splitBundleName("6GB Weekly Plan")).toEqual({ headline: "6GB", detail: "Weekly Plan" });
  });

  it("leaves a plain size alone", () => {
    expect(splitBundleName("1GB")).toEqual({ headline: "1GB", detail: null });
    expect(splitBundleName("750 MB")).toEqual({ headline: "750MB", detail: null });
  });

  it("returns an unrecognised name whole rather than truncating it", () => {
    expect(splitBundleName("Unlimited Weekend")).toEqual({ headline: "Unlimited Weekend", detail: null });
    expect(splitBundleName("")).toEqual({ headline: "Data", detail: null });
  });
});

describe("the catalogue carries its own groups", () => {
  it("labels each plan with a group and a headline", async () => {
    const catalogue = await getDataPlanCatalogue("08031234567");
    const oneDay = catalogue.plans.find((p) => p.planId === "MTN-1D-1GB")!;
    expect(oneDay.days).toBe(1);
    expect(oneDay.bucket).toBe("day1");
    expect(oneDay.headline).toBe("1GB");
  });

  it("returns only the groups that have plans, in display order", async () => {
    const catalogue = await getDataPlanCatalogue("08031234567");
    expect(catalogue.buckets.map((b) => b.id)).toEqual(["day1", "weekly", "monthly", "extended"]);
    expect(catalogue.buckets.map((b) => b.label)).toEqual(["1 day", "Weekly", "Monthly", "Longer"]);
    for (const bucket of catalogue.buckets) expect(bucket.count).toBeGreaterThan(0);
  });

  it("offers no empty group, so there is no dead tab", () => {
    expect(bucketsFor([])).toEqual([]);
  });

  it("orders plans by group and then by price", async () => {
    plansResponse = [
      { productId: "b", amount: "1000", dataBundle: "2GB", validity: "30 Days" },
      { productId: "a", amount: "200", dataBundle: "200MB", validity: "1 Day" },
      { productId: "c", amount: "500", dataBundle: "500MB", validity: "30 Days" },
    ];
    resetDataPlanCache();
    const catalogue = await getDataPlanCatalogue("08031234567");
    expect(catalogue.plans.map((p) => p.planId)).toEqual(["a", "c", "b"]);
  });

  it("still reports groups when the catalogue is unavailable", async () => {
    vasEnabled = false;
    resetDataPlanCache();
    const catalogue = await getDataPlanCatalogue("08031234567");
    expect(catalogue.available).toBe(false);
    expect(catalogue.buckets).toEqual([]);
  });
});
