import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const fees = await import("../fees");

const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE card_settings (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      description text,
      updated_at timestamp DEFAULT now(),
      updated_by text
    );
  `);
});

afterAll(async () => {
  await client.close();
});

describe("prices match the spec", () => {
  it("charges $3 to issue a USD card", () => {
    expect(fees.DEFAULT_CARD_ISSUANCE_FEE_USD).toBe(3);
  });

  it("charges ₦2,500 to issue an NGN card", () => {
    expect(fees.DEFAULT_CARD_ISSUANCE_FEE_NGN).toBe(2_500);
  });

  it("treats the old ₦2,000 default as superseded, and nothing else", () => {
    expect(fees.ISSUANCE_FEE_NGN_SUPERSEDED_VALUES).toContain("2000");
    expect(fees.ISSUANCE_FEE_NGN_SUPERSEDED_VALUES).toContain("2000.00");
    expect(fees.ISSUANCE_FEE_NGN_SUPERSEDED_VALUES).not.toContain("2500");
    for (const chosen of ["1500", "2200", "3000", "2499", "0"]) {
      expect(fees.ISSUANCE_FEE_NGN_SUPERSEDED_VALUES).not.toContain(chosen);
    }
  });

  it("charges $2.00 per maintenance cycle", () => {
    expect(fees.DEFAULT_CARD_MAINTENANCE_FEE_USD).toBe(2);
  });

  it("treats every previous default as superseded, so the stored price moves forward", () => {
    expect(fees.MAINTENANCE_FEE_SUPERSEDED_VALUES).toContain("1.5");
    expect(fees.MAINTENANCE_FEE_SUPERSEDED_VALUES).toContain("1.50");
    expect(fees.MAINTENANCE_FEE_SUPERSEDED_VALUES).toContain("0.5");
    expect(fees.MAINTENANCE_FEE_SUPERSEDED_VALUES).not.toContain(
      String(fees.DEFAULT_CARD_MAINTENANCE_FEE_USD),
    );
    expect(fees.MAINTENANCE_FEE_SUPERSEDED_VALUES).not.toContain("2");
    expect(fees.MAINTENANCE_FEE_SUPERSEDED_VALUES).not.toContain("2.00");
  });

  it("is still well inside the slipped-decimal ceiling", () => {
    expect(fees.DEFAULT_CARD_MAINTENANCE_FEE_USD).toBeLessThan(fees.MAX_CARD_MAINTENANCE_FEE_USD);
  });

  it("bills on 30-day cycles", () => {
    expect(fees.MAINTENANCE_CYCLE_DAYS).toBe(30);
  });
});

describe("only USD cards attract a maintenance fee", () => {
  it("excludes NGN cards", () => {
    expect(fees.attractsMaintenanceFee("NGN")).toBe(false);
    expect(fees.attractsMaintenanceFee("ngn")).toBe(false);
  });

  it("includes USD cards, and treats a missing currency as USD", () => {
    expect(fees.attractsMaintenanceFee("USD")).toBe(true);
    expect(fees.attractsMaintenanceFee(null)).toBe(true);
    expect(fees.attractsMaintenanceFee(undefined)).toBe(true);
  });
});

describe("FX comes from the operator-controlled setting, not a hardcoded rate", () => {
  it("reads fx_base_rate from card_settings", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1750');`);
    expect(await fees.ngnPerUsd(testDb as any)).toBe(1750);
  });

  it("prices maintenance at the operator's rate", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1800');`);
    expect(await fees.maintenanceFeeNgn(testDb as any)).toBe(3600);
  });

  it("does NOT apply the customer FX markup to our own fee", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate','1600'), ('fx_markup_rate','0.5');`);
    expect(await fees.maintenanceFeeNgn(testDb as any)).toBe(3200);
  });

  it("REFUSES to price a fee when no rate is configured", async () => {
    await client.exec(`DELETE FROM card_settings;`);
    delete process.env.NGN_USD_RATE;
    await expect(fees.ngnPerUsd(testDb as any)).rejects.toThrow(fees.FxNotConfiguredError);
  });

  it("REFUSES a non-numeric or non-positive configured rate rather than substituting one", async () => {
    for (const bad of ["not-a-number", "0", "-5"]) {
      await client.exec(`DELETE FROM card_settings;
        INSERT INTO card_settings (key, value) VALUES ('fx_base_rate','${bad}'), ('fx_markup_rate','0.015');`);
      await expect(fees.ngnPerUsd(testDb as any), `rate "${bad}" was accepted`).rejects.toThrow(
        fees.FxNotConfiguredError,
      );
    }
  });

  it("prices normally once the operator has configured a rate", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate','1500'), ('fx_markup_rate','0.015');`);
    expect(await fees.ngnPerUsd(testDb as any)).toBe(1500);
  });
});

describe("issuance pricing", () => {
  it("converts the USD price at the current rate", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1700');`);
    expect(await fees.issuanceFeeNgn(testDb as any, "USD")).toBe(5_100);
  });

  it("prices an NGN card in naira, so FX movement does not change it", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '9999');`);
    expect(await fees.issuanceFeeNgn(testDb as any, "NGN")).toBe(2_500);
  });
});

describe("the issuance quote", () => {
  const NOW = new Date("2026-09-01T12:00:00Z");

  it("quotes the naira, the dollars and the rate together", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1700');`);
    const q = await fees.issuanceQuote(testDb as any, "USD", NOW);
    expect(q.currency).toBe("USD");
    expect(q.amountNgn).toBe(5_100);
    expect(q.amountUsd).toBe(3);
    expect(q.baseRate).toBe(1700);
    expect(q.priced).toBe("$3");
  });

  it("agrees with issuanceFeeNgn, which is what actually debits the wallet", async () => {
    for (const rate of ["1500", "1650", "1700.55", "2000"]) {
      await client.exec(`DELETE FROM card_settings;
        INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '${rate}');`);
      const q = await fees.issuanceQuote(testDb as any, "USD", NOW);
      expect(q.amountNgn, `rate ${rate}`).toBe(await fees.issuanceFeeNgn(testDb as any, "USD"));
    }
  });

  it("uses the WHOLESALE rate — no markup on our own fee", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate','1600'), ('fx_markup_rate','0.5');`);
    const q = await fees.issuanceQuote(testDb as any, "USD", NOW);
    expect(q.baseRate).toBe(1600);
    expect(q.amountNgn).toBe(4_800);
  });

  it("reports where the rate came from, so a silent fallback is visible", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1700');`);
    expect((await fees.issuanceQuote(testDb as any, "USD", NOW)).rateSource).toBe("operator");

    await client.exec(`DELETE FROM card_settings;`);
    delete process.env.NGN_USD_RATE;
    await expect(fees.issuanceQuote(testDb as any, "USD", NOW)).rejects.toThrow(
      fees.FxNotConfiguredError,
    );
  });

  it("carries no rate at all for an NGN card, rather than an unused one", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '9999');`);
    const q = await fees.issuanceQuote(testDb as any, "NGN", NOW);
    expect(q.amountNgn).toBe(2_500);
    expect(q.priced).toBe("₦2,500");
    expect(q.amountUsd).toBeNull();
    expect(q.baseRate).toBeNull();
    expect(q.rateSource).toBeNull();
  });

  it("stamps an expiry the client can refresh against", async () => {
    const q = await fees.issuanceQuote(testDb as any, "USD", NOW);
    expect(q.quotedAt).toBe(NOW.toISOString());
    expect(new Date(q.expiresAt).getTime() - NOW.getTime()).toBe(
      fees.ISSUANCE_QUOTE_TTL_SECONDS * 1000,
    );
    expect(q.expiresInSeconds).toBe(fees.ISSUANCE_QUOTE_TTL_SECONDS);
  });

  it("has a TTL long enough to read a dialog and short enough to still be true", () => {
    expect(fees.ISSUANCE_QUOTE_TTL_SECONDS).toBeGreaterThanOrEqual(30);
    expect(fees.ISSUANCE_QUOTE_TTL_SECONDS).toBeLessThanOrEqual(300);
  });

  it("moves with the operator's price as well as the rate", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES
        ('fx_base_rate', '1000'), ('card_issuance_fee_usd', '5');`);
    const q = await fees.issuanceQuote(testDb as any, "USD", NOW);
    expect(q.amountUsd).toBe(5);
    expect(q.amountNgn).toBe(5_000);
    expect(q.priced).toBe("$5");
  });
});

describe("the confirm-time price check", () => {
  it("accepts the figure that was displayed", () => {
    expect(fees.issuancePriceAgrees(5_100, 5_100)).toBe(true);
  });

  it("tolerates a sub-kobo rounding artefact from the JSON round trip", () => {
    expect(fees.issuancePriceAgrees(5_100.001, 5_100)).toBe(true);
    expect(fees.issuancePriceAgrees(5_099.999, 5_100)).toBe(true);
  });

  it("refuses a real disagreement, which is a price the customer did not agree to", () => {
    expect(fees.issuancePriceAgrees(5_100, 5_200)).toBe(false);
    expect(fees.issuancePriceAgrees(5_100, 5_100.5)).toBe(false);
    expect(fees.issuancePriceAgrees(5_100, 5_100.01)).toBe(false);
  });

  it("refuses a non-numeric claim rather than treating it as agreement", () => {
    expect(fees.issuancePriceAgrees(NaN, 5_100)).toBe(false);
    expect(fees.issuancePriceAgrees(Infinity, 5_100)).toBe(false);
    expect(fees.issuancePriceAgrees(parseFloat("nonsense"), 5_100)).toBe(false);
  });
});

describe("billing cycles", () => {
  const now = new Date("2026-06-01T12:00:00Z");

  it("charges nothing until the first 30-day cycle has elapsed", () => {
    for (const age of [0, 1, 15, 29]) {
      const info = fees.cycleInfo(new Date(now.getTime() - age * DAY), now);
      expect(info.isBillable).toBe(false);
      expect(info.cycle).toBe(0);
    }
  });

  it("starts billing on day 30", () => {
    const info = fees.cycleInfo(new Date(now.getTime() - 30 * DAY), now);
    expect(info.isBillable).toBe(true);
    expect(info.cycle).toBe(1);
    expect(info.daysOverdue).toBe(0);
  });

  it("anchors cycles to creation, so paying late does not delay future cycles", () => {
    const info = fees.cycleInfo(new Date(now.getTime() - 65 * DAY), now);
    expect(info.cycle).toBe(2);
    expect(info.daysOverdue).toBe(5);
  });

  it("treats a cycle as charged only once payment lands on or after its due date", () => {
    const dueAt = new Date("2026-06-01T00:00:00Z");
    expect(fees.isCycleAlreadyCharged(null, dueAt)).toBe(false);
    expect(fees.isCycleAlreadyCharged(new Date("2026-05-31T23:59:00Z"), dueAt)).toBe(false);
    expect(fees.isCycleAlreadyCharged(dueAt, dueAt)).toBe(true);
    expect(fees.isCycleAlreadyCharged(new Date("2026-06-02T00:00:00Z"), dueAt)).toBe(true);
  });
});

describe("the non-payment schedule is measured in real days", () => {
  it("terminates at day 10, not after five cron runs", () => {
    expect(fees.NSF_TERMINATION_DAY).toBe(10);
    expect(fees.nsfStageFor(10)).toBe("terminate");
  });

  it("warns at day 7, a full 3 days before termination", () => {
    expect(fees.NSF_FINAL_WARNING_DAY).toBe(7);
    expect(fees.NSF_WARNING_LEAD_DAYS).toBeGreaterThanOrEqual(3);
    expect(fees.nsfStageFor(7)).toBe("final_warning");
  });

  it("walks the stages in order as real days pass", () => {
    expect(fees.nsfStageFor(0)).toBe("notice");
    expect(fees.nsfStageFor(1)).toBe("notice");
    expect(fees.nsfStageFor(2)).toBe("notice");
    expect(fees.nsfStageFor(3)).toBe("reminder");
    expect(fees.nsfStageFor(6)).toBe("reminder");
    expect(fees.nsfStageFor(7)).toBe("final_warning");
    expect(fees.nsfStageFor(9)).toBe("final_warning");
    expect(fees.nsfStageFor(10)).toBe("terminate");
  });

  it("jumps straight to the correct stage if runs were missed", () => {
    expect(fees.nsfStageFor(12)).toBe("terminate");
    expect(fees.nsfStageFor(365)).toBe("terminate");
  });

  it("returns no stage before the fee is due", () => {
    expect(fees.nsfStageFor(-1)).toBeNull();
    expect(fees.nsfStageFor(NaN)).toBeNull();
  });

  it("counts down to termination truthfully, and never below zero", () => {
    expect(fees.daysUntilTermination(0)).toBe(10);
    expect(fees.daysUntilTermination(7)).toBe(3);
    expect(fees.daysUntilTermination(9)).toBe(1);
    expect(fees.daysUntilTermination(10)).toBe(0);
    expect(fees.daysUntilTermination(99)).toBe(0);
  });
});

describe("termination is reachable", () => {
  it("keeps frozen cards in scope for the maintenance run", () => {
    expect(fees.MAINTENANCE_ELIGIBLE_STATUSES).toContain("frozen");
    expect(fees.MAINTENANCE_ELIGIBLE_STATUSES).toContain("active");
  });

  it("excludes terminated cards, which are genuinely final", () => {
    expect(fees.MAINTENANCE_ELIGIBLE_STATUSES).not.toContain("terminated");
  });

  it("freezes strictly before it terminates, so freezing cannot skip termination", () => {
    const freeze = fees.NSF_SCHEDULE.find((s) => s.stage === "final_warning")!.day;
    const terminate = fees.NSF_SCHEDULE.find((s) => s.stage === "terminate")!.day;
    expect(freeze).toBeLessThan(terminate);
  });
});

describe("stage encoding prevents repeated warnings", () => {
  it("gives every stage a distinct, increasing marker", () => {
    const days = fees.NSF_SCHEDULE.map((s) => fees.nsfDayForStage(s.stage));
    expect(new Set(days).size).toBe(days.length);
    expect([...days].sort((a, b) => a - b)).toEqual(days);
  });

  it("never encodes a stage as 0, which is the not-in-arrears marker", () => {
    for (const { stage } of fees.NSF_SCHEDULE) {
      expect(fees.nsfDayForStage(stage)).toBeGreaterThan(0);
    }
  });
});

describe("card prices come from card_settings", () => {
  async function setPrice(key: string, value: string) {
    await client.query(
      `INSERT INTO card_settings (key, value) VALUES ('${key}', '${value}')
       ON CONFLICT (key) DO UPDATE SET value = '${value}'`,
    );
  }
  async function clearPrices() {
    await client.query(
      `DELETE FROM card_settings WHERE key LIKE 'card_issuance%' OR key LIKE 'card_maintenance%'`,
    );
  }

  beforeEach(clearPrices);

  it("falls back to the compiled defaults when nothing is set", async () => {
    const pricing = await fees.cardPricing(testDb);
    expect(pricing.issuanceUsd).toBe(fees.DEFAULT_CARD_ISSUANCE_FEE_USD);
    expect(pricing.issuanceNgn).toBe(fees.DEFAULT_CARD_ISSUANCE_FEE_NGN);
    expect(pricing.maintenanceUsd).toBe(fees.DEFAULT_CARD_MAINTENANCE_FEE_USD);
    expect(pricing.source).toEqual({
      issuanceUsd: "default",
      issuanceNgn: "default",
      maintenanceUsd: "default",
    });
  });

  it("reduces the USD card from $3 to $2 when an admin sets it", async () => {
    await setPrice("card_issuance_fee_usd", "2");
    const pricing = await fees.cardPricing(testDb);
    expect(pricing.issuanceUsd).toBe(2);
    expect(pricing.source.issuanceUsd).toBe("operator");
  });

  it("moves the naira actually charged, not just the quoted dollars", async () => {
    await setPrice("fx_base_rate", "1000");
    await setPrice("card_issuance_fee_usd", "3");
    expect(await fees.issuanceFeeNgn(testDb, "USD")).toBe(3000);

    await setPrice("card_issuance_fee_usd", "2");
    expect(await fees.issuanceFeeNgn(testDb, "USD")).toBe(2000);
  });

  it("prices an NGN card in naira, so the FX rate does not move it", async () => {
    await setPrice("fx_base_rate", "1000");
    await setPrice("card_issuance_fee_ngn", "1500");
    expect(await fees.issuanceFeeNgn(testDb, "NGN")).toBe(1500);
    await setPrice("fx_base_rate", "2000");
    expect(await fees.issuanceFeeNgn(testDb, "NGN")).toBe(1500);
  });

  it("moves the maintenance charge too", async () => {
    await setPrice("fx_base_rate", "1000");
    await setPrice("card_maintenance_fee_usd", "1.5");
    expect(await fees.maintenanceFeeNgn(testDb)).toBe(1500);
    await setPrice("card_maintenance_fee_usd", "0.75");
    expect(await fees.maintenanceFeeNgn(testDb)).toBe(750);
  });

  it("accepts zero, which is how an operator makes a card free", async () => {
    await setPrice("card_issuance_fee_usd", "0");
    const pricing = await fees.cardPricing(testDb);
    expect(pricing.issuanceUsd).toBe(0);
    expect(pricing.source.issuanceUsd).toBe("operator");
    expect(await fees.issuanceFeeNgn(testDb, "USD")).toBe(0);
  });

  it.each(["-1", "abc", "", "  "])("ignores %o and uses the default", async (value) => {
    await setPrice("card_issuance_fee_usd", value);
    const pricing = await fees.cardPricing(testDb);
    expect(pricing.issuanceUsd).toBe(fees.DEFAULT_CARD_ISSUANCE_FEE_USD);
    expect(pricing.source.issuanceUsd).toBe("default");
  });

  it("ignores a price past the slipped-decimal ceiling rather than charging it", async () => {
    await setPrice("card_issuance_fee_usd", String(fees.MAX_CARD_ISSUANCE_FEE_USD + 1));
    const pricing = await fees.cardPricing(testDb);
    expect(pricing.issuanceUsd).toBe(fees.DEFAULT_CARD_ISSUANCE_FEE_USD);
  });

  it("never throws when the settings table cannot be read", async () => {
    const broken = {
      select: () => ({ from: () => ({ where: async () => { throw new Error("no table"); } }) }),
    } as any;
    const pricing = await fees.cardPricing(broken);
    expect(pricing.issuanceUsd).toBe(fees.DEFAULT_CARD_ISSUANCE_FEE_USD);
    expect(pricing.source.issuanceUsd).toBe("default");
  });
});

describe("what the admin panel may save as a price", () => {
  it.each([
    ["card_issuance_fee_usd", "2"],
    ["card_issuance_fee_usd", "0"],
    ["card_issuance_fee_ngn", "1500"],
    ["card_maintenance_fee_usd", "1.50"],
  ])("accepts %s = %o", (key, value) => {
    expect(fees.validateCardPricingSetting(key, value)).toEqual({ ok: true });
  });

  it.each([
    ["card_issuance_fee_usd", "-1"],
    ["card_issuance_fee_usd", "abc"],
    ["card_issuance_fee_usd", "500"],
    ["card_maintenance_fee_usd", "999"],
    ["card_issuance_fee_ngn", "-5"],
  ])("rejects %s = %o with a reason", (key, value) => {
    const r = fees.validateCardPricingSetting(key, value);
    expect(r?.ok).toBe(false);
    expect(r?.error).toBeTruthy();
  });

  it("returns null for a key it does not own, so the caller carries on", () => {
    expect(fees.validateCardPricingSetting("fx_base_rate", "1650")).toBeNull();
  });

  it("is reachable through the admin route's single validation gate", async () => {
    const { validateFxSetting, isFxSettingKey } = await import("../fx.js");
    for (const seed of fees.CARD_PRICING_SETTING_SEEDS) {
      expect(isFxSettingKey(seed.key), `${seed.key} must be whitelisted`).toBe(true);
      expect(validateFxSetting(seed.key, seed.value).ok).toBe(true);
    }
    expect(validateFxSetting("card_issuance_fee_usd", "-1").ok).toBe(false);
    expect(validateFxSetting("card_issuance_fee_usd", "500").ok).toBe(false);
  });

  it("seeds a row for every price, or the admin panel cannot edit it", () => {
    expect(fees.CARD_PRICING_SETTING_SEEDS.map((s) => s.key).sort()).toEqual([
      "card_issuance_fee_ngn",
      "card_issuance_fee_usd",
      "card_maintenance_fee_usd",
    ]);
    for (const seed of fees.CARD_PRICING_SETTING_SEEDS) {
      expect(fees.validateCardPricingSetting(seed.key, seed.value)).toEqual({ ok: true });
    }
  });
});

describe("formatting a price for the customer", () => {
  it("shows a whole dollar amount without decimals", () => {
    expect(fees.formatUsdPrice(3)).toBe("$3");
    expect(fees.formatUsdPrice(2)).toBe("$2");
  });

  it("keeps the cents when there are cents", () => {
    expect(fees.formatUsdPrice(1.5)).toBe("$1.50");
    expect(fees.formatUsdPrice(0.75)).toBe("$0.75");
  });

  it("shows a free card as $0", () => {
    expect(fees.formatUsdPrice(0)).toBe("$0");
  });
});

describe("there is no free period", () => {
  it("bills from the day the card is created, one cycle at a time", () => {
    const created = new Date("2026-01-01T00:00:00Z");
    expect(fees.cycleInfo(created, new Date("2026-01-15T00:00:00Z")).cycle).toBe(0);
    expect(fees.cycleInfo(created, new Date("2026-01-31T00:00:00Z")).cycle).toBe(1);
    expect(fees.cycleInfo(created, new Date("2026-03-02T00:00:00Z")).cycle).toBe(2);
  });

  it("does not report a free-period length anywhere", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const routes = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8");
    const code = routes.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(code).not.toContain("freeForFirstDays:");
  });
});
