/**
 * The utility convenience fee, per biller.
 *
 * ## Why this replaced a single flat fee
 *
 * `computeUtilityConvenienceFee()` took no arguments, and both the cable and the electricity
 * route called it identically — so one figure applied to both products. "₦200 on DSTV, ₦100
 * on Startimes, nothing on electricity" was not expressible at all.
 *
 * The replacement has exactly one rule: **the fee is the value recorded for that exact
 * biller, and no entry means no fee.** No flat fallback, no per-kind default, no precedence
 * ladder. That austerity is deliberate — a ladder between two settings is precisely how the
 * previous pricing bug happened, where an operator read a discount table and a fee control as
 * one thing and typed ₦200 into the wrong one.
 *
 * These tests pin the rule, the sign, and the fact that a broken config charges NOTHING
 * rather than guessing.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { feeForBiller, parseUtilityFees } = await import("../fees.js");
const { validateControlValue } = await import("../controls.js");
const { MANDATE_MIN_HEADROOM_NGN } = await import("../subscriptions/mandate.js");

const SRC = join(import.meta.dirname, "..");

/** Strip comments, so a source assertion checks code and not the docblock describing it. */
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
    // The exact requirement: a fee on TV, none on electricity.
    expect(feeForBiller(TABLE, "electricity", "IKEJA")).toBe(0);
    expect(feeForBiller(TABLE, "electricity", "EKO")).toBe(0);
  });

  it("charges nothing for a cable biller with no entry", () => {
    // No entry means no fee. There is deliberately no flat fallback to inherit.
    expect(feeForBiller(TABLE, "cable", "SomeNewTV")).toBe(0);
  });

  it("matches a biller id however it is spelled", () => {
    /*
     * The same biller arrives as `DSTV`, `dstv` and `Star Times` from different directions —
     * the client enum, the ledger, and the provider. A fee that silently stopped applying
     * because of capitalisation would be a pricing bug nobody could see.
     */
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
    /*
     * A fee that appears because JSON broke is money taken from a customer nobody
     * configured. Every failure path returns an empty table rather than a default figure.
     */
    expect(parseUtilityFees("{not json")).toEqual({});
    expect(parseUtilityFees("[]")).toEqual({});
    expect(parseUtilityFees("null")).toEqual({});
    expect(parseUtilityFees(null)).toEqual({});
    expect(parseUtilityFees(undefined)).toEqual({});
  });

  it("drops a negative, because a negative fee would be a discount", () => {
    // Utility routes only ever ADD. Conflating the two directions is the bug this area was
    // fixed for; a negative must not survive parsing.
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
  /*
   * `parseUtilityFees` tolerating junk is right at READ time — a broken config must not
   * invent a charge. But that same tolerance means a typo saved through the admin endpoint
   * would be accepted, shown back as saved, and silently stop charging every configured fee.
   * The failure would be invisible until somebody noticed the revenue had gone.
   */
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
    // The message has to teach the distinction, or the operator just tries again.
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

  /*
   * The upper bound, coupled to the subscription mandate headroom.
   *
   * This fee is added to every charge, including a subscription's automated debit. A
   * subscription's authorised ceiling is `amount + max(10%, ₦MANDATE_MIN_HEADROOM_NGN)`, and
   * the flat floor is the only part guaranteed present on a small subscription — so a fee above
   * it can push a fee-bearing subscription past what its owner authorised and suspend it on the
   * next cycle. The write path caps the fee against the SAME constant the headroom is built
   * from, so the two cannot drift.
   */
  it("refuses a fee above the mandate headroom floor, with the reason", () => {
    const over = MANDATE_MIN_HEADROOM_NGN + 1;
    const result = validateControlValue("vas_convenience_fees", `{"cable":{"DSTV":${over}}}`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(String(MANDATE_MIN_HEADROOM_NGN));
      // The message must connect the fee to the subscription it would break.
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
    /*
     * Guards the coupling: the cap must be the imported `MANDATE_MIN_HEADROOM_NGN`, so raising
     * the headroom raises the cap. A hardcoded literal here would be a second source of truth
     * that silently disagrees the day the headroom changes.
     */
    const controls = codeOnly(readFileSync(join(SRC, "controls.ts"), "utf8"));
    expect(controls).toContain("MANDATE_MIN_HEADROOM_NGN");
    expect(controls).toMatch(/n > MANDATE_MIN_HEADROOM_NGN/);
  });
});

describe("the routes ask for the fee per biller", () => {
  const routesRaw = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
  /*
   * Comments stripped before asserting. The docblocks around this code necessarily WRITE OUT
   * the call being described, so a naive match on the source text finds prose and fails on a
   * correct file — which is exactly what happened when this was first written.
   */
  const routes = routesRaw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  it("cable passes its provider", () => {
    expect(routes).toContain('computeUtilityConvenienceFee("cable", input.provider)');
  });

  it("electricity passes its disco", () => {
    expect(routes).toContain('computeUtilityConvenienceFee("electricity", input.disco)');
  });

  it("no call site asks for a fee without saying which biller", () => {
    // A no-argument call would be the old all-or-nothing behaviour creeping back.
    expect(routes).not.toMatch(/computeUtilityConvenienceFee\(\s*\)/);
  });

  it("the customer endpoint requires both kind and biller", () => {
    /*
     * Defaulting either one would answer a question the caller did not ask — "the cable fee"
     * when they meant electricity — and this endpoint exists precisely so the number it
     * returns is the number that will be debited.
     */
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
    /*
     * One place to stop charging during an incident is worth keeping, and it must short-circuit
     * — reading the table first and then discarding the result would still be correct, but the
     * ordering is what makes the switch obviously authoritative to anyone reading the function.
     */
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
    // A migration of a pricing control must not change any price. The operator narrows it
    // afterwards, deliberately.
    expect(migration).toContain("CABLE_BILLERS.map");
    expect(migration).toContain("DISCOS.map");
  });

  it("writes nothing when the legacy fee was disabled", () => {
    /*
     * Seeding figures behind a switch that is off would mean flipping the master switch later
     * starts charging fees for billers nobody chose — the opposite of the explicitness this
     * change exists for.
     */
    expect(migration).toContain("if (!enabled)");
  });

  it("never overwrites an operator's own configuration", () => {
    expect(migration).toContain("hasEntries");
  });

  it("leaves an unparseable value alone rather than replacing it", () => {
    // It is already inert on every read path; overwriting would destroy what somebody typed.
    expect(migration).toContain("left untouched");
  });
});
