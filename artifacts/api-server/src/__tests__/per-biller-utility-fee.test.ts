import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { feeForBiller, parseUtilityFees } = await import("../fees.js");
const { validateControlValue } = await import("../controls.js");
const { MANDATE_MIN_HEADROOM_NGN } = await import("../subscriptions/mandate.js");

const SRC = join(import.meta.dirname, "..");

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

const TABLE = parseUtilityFees(
  JSON.stringify({ cable: { DSTV: 200, GOTV: 200, Startimes: 100 }, electricity: {} }),
);

describe("the fee is per biller", () => {
  it("charges each cable biller its own amount", () => {
    expect(feeForBiller(TABLE, "cable", "DSTV")).toBe(200);
    expect(feeForBiller(TABLE, "cable", "GOTV")).toBe(200);
    expect(feeForBiller(TABLE, "cable", "Startimes")).toBe(100);
  });

  it("charges nothing for electricity when its table is empty", () => {
    expect(feeForBiller(TABLE, "electricity", "IKEJA")).toBe(0);
    expect(feeForBiller(TABLE, "electricity", "EKO")).toBe(0);
  });

  it("charges nothing for a cable biller with no entry", () => {
    expect(feeForBiller(TABLE, "cable", "SomeNewTV")).toBe(0);
  });

  it("matches a biller id however it is spelled", () => {
    expect(feeForBiller(TABLE, "cable", "dstv")).toBe(200);
    expect(feeForBiller(TABLE, "cable", "  DSTV  ")).toBe(200);
    expect(feeForBiller(parseUtilityFees('{"cable":{"Star-Times":100}}'), "cable", "startimes")).toBe(100);
  });

  it("returns nothing for a missing biller id", () => {
    expect(feeForBiller(TABLE, "cable", null)).toBe(0);
    expect(feeForBiller(TABLE, "cable", undefined)).toBe(0);
    expect(feeForBiller(TABLE, "cable", "")).toBe(0);
  });
});

describe("parseUtilityFees never invents a charge", () => {
  it("treats malformed JSON as no fees", () => {
    expect(parseUtilityFees("{not json")).toEqual({});
    expect(parseUtilityFees("[]")).toEqual({});
    expect(parseUtilityFees("null")).toEqual({});
    expect(parseUtilityFees(null)).toEqual({});
    expect(parseUtilityFees(undefined)).toEqual({});
  });

  it("drops a negative, because a negative fee would be a discount", () => {
    const parsed = parseUtilityFees('{"cable":{"DSTV":-200,"GOTV":150}}');
    expect(parsed.cable).toEqual({ GOTV: 150 });
  });

  it("keeps an explicit zero, which is different from unconfigured", () => {
    const parsed = parseUtilityFees('{"cable":{"DSTV":0}}');
    expect(parsed.cable).toEqual({ DSTV: 0 });
    expect(feeForBiller(parsed, "cable", "DSTV")).toBe(0);
  });

  it("ignores unknown kinds and non-numeric values", () => {
    const parsed = parseUtilityFees('{"airtime":{"MTN":5},"cable":{"DSTV":"nope","GOTV":"150"}}');
    expect((parsed as Record<string, unknown>).airtime).toBeUndefined();
    expect(parsed.cable).toEqual({ GOTV: 150 });
  });

  it("omits an empty table rather than storing one", () => {
    expect(parseUtilityFees('{"cable":{}}')).toEqual({});
  });
});

describe("the write path is strict where the read path is lenient", () => {
  it("refuses invalid JSON", () => {
    const result = validateControlValue("vas_convenience_fees", "{nope");
    expect(result.ok).toBe(false);
  });

  it("refuses an unknown kind", () => {
    const result = validateControlValue("vas_convenience_fees", '{"airtime":{"MTN":5}}');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("airtime");
  });

  it("refuses a negative with an explanation of why", () => {
    const result = validateControlValue("vas_convenience_fees", '{"cable":{"DSTV":-200}}');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/discount/i);
  });

  it("accepts a valid table and stores it canonically", () => {
    const result = validateControlValue("vas_convenience_fees", '{"cable":{"DSTV":200}}');
    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.value)).toEqual({ cable: { DSTV: 200 } });
  });

  it("accepts an empty table, which is how every fee is turned off", () => {
    expect(validateControlValue("vas_convenience_fees", "{}").ok).toBe(true);
  });

  it("refuses a fee above the mandate headroom floor, with the reason", () => {
    const over = MANDATE_MIN_HEADROOM_NGN + 1;
    const result = validateControlValue("vas_convenience_fees", `{"cable":{"DSTV":${over}}}`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(String(MANDATE_MIN_HEADROOM_NGN));
      expect(result.error).toMatch(/subscription/i);
    }
  });

  it("accepts a fee exactly at the floor — that is always covered by the headroom", () => {
    const atFloor = validateControlValue(
      "vas_convenience_fees",
      `{"electricity":{"IKEDC":${MANDATE_MIN_HEADROOM_NGN}}}`,
    );
    expect(atFloor.ok).toBe(true);
  });

  it("is bounded by the mandate constant itself, not a re-typed number", () => {
    const controls = codeOnly(readFileSync(join(SRC, "controls.ts"), "utf8"));
    expect(controls).toContain("MANDATE_MIN_HEADROOM_NGN");
    expect(controls).toMatch(/n > MANDATE_MIN_HEADROOM_NGN/);
  });
});

describe("the routes ask for the fee per biller", () => {
  const routesRaw = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
  const routes = routesRaw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  it("cable passes its provider", () => {
    expect(routes).toContain('computeUtilityConvenienceFee("cable", input.provider)');
  });

  it("electricity passes its disco", () => {
    expect(routes).toContain('computeUtilityConvenienceFee("electricity", input.disco)');
  });

  it("no call site asks for a fee without saying which biller", () => {
    expect(routes).not.toMatch(/computeUtilityConvenienceFee\(\s*\)/);
  });

  it("the customer endpoint requires both kind and biller", () => {
    const handler = routes.slice(
      routes.indexOf('app.get("/api/bills/utility-fee"'),
      routes.indexOf('app.post("/api/bills/verify-customer"'),
    );
    expect(handler).toContain("biller is required");
    expect(handler).toContain('kind !== "cable" && kind !== "electricity"');
    expect(handler).toContain("computeUtilityConvenienceFee(kind, biller)");
  });
});

describe("the master switch still forces every fee to zero", () => {
  it("is checked before the table is consulted", () => {
    const fees = readFileSync(join(SRC, "fees.ts"), "utf8");
    const fn = fees.slice(fees.indexOf("export async function computeUtilityConvenienceFee"));
    const body = fn.slice(0, fn.indexOf("\n}"));
    expect(body.indexOf('getControlBool("vas_convenience_fee_enabled")')).toBeLessThan(
      body.indexOf("parseUtilityFees("),
    );
    expect(body).toContain("if (!enabled) return 0");
  });
});

describe("the migration carries the old flat fee forward without changing a price", () => {
  const migration = readFileSync(join(SRC, "migrate_per_biller_fees.ts"), "utf8");

  it("copies the legacy value to every biller when it was enabled", () => {
    expect(migration).toContain("CABLE_BILLERS.map");
    expect(migration).toContain("DISCOS.map");
  });

  it("writes nothing when the legacy fee was disabled", () => {
    expect(migration).toContain("if (!enabled)");
  });

  it("never overwrites an operator's own configuration", () => {
    expect(migration).toContain("hasEntries");
  });

  it("leaves an unparseable value alone rather than replacing it", () => {
    expect(migration).toContain("left untouched");
  });
});
