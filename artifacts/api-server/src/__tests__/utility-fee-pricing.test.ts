/**
 * Utility pricing: the convenience fee is ADDED, and the discount table does not apply.
 *
 * ## The bug this file exists for
 *
 * The mobile cable screen displayed a ₦2,150 DSTV Padi package as "pay ₦1,950" with a
 * green "Save ₦200" pill, then posted `amount: "2150"` — and the customer was debited
 * ₦2,150 plus the convenience fee. Nobody was ever charged ₦1,950.
 *
 * It happened because there are TWO admin knobs with opposite signs:
 *
 *   • `biller_instant_discounts` — a DISCOUNT. Positive means money OFF. Applied by the
 *     airtime and data routes ONLY.
 *   • `utility_convenience_fee` — a FEE. Positive means money ADDED. Applied by the cable
 *     and electricity routes.
 *
 * An operator wanting a ₦200 fee found a box labelled with the biller's name and a naira
 * amount, and typed 200 into the discount table. Nothing pushed back — the table cannot
 * express a markup at all — the value was served to clients, and three code paths
 * rendered it as a saving the server would never honour.
 *
 * The cable and electricity debit arithmetic had NO test of any kind before this file,
 * which is how a money path went years without anybody noticing the two knobs had been
 * conflated. These tests assert the arithmetic from source and pin the boundary that now
 * stops the dead half of the table reaching a client.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  APPLIED_DISCOUNT_KINDS,
  customerFacingDiscountRules,
  isAppliedDiscountKind,
  parseDiscountRules,
  quoteDiscount,
} = await import("../billerDiscounts.js");

const SRC = join(import.meta.dirname, "..");
const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");

/** The body of one route handler, so an assertion cannot accidentally match another. */
function routeBody(marker: string, endMarker: string): string {
  const from = routes.indexOf(marker);
  expect(from, `route not found: ${marker}`).toBeGreaterThan(-1);

  /*
   * The end of the HANDLER, not a fixed byte count.
   *
   * This was `from + 6000` whenever `endMarker` appears BEFORE `marker` in the file — which is
   * the case for cable, because the electricity route is declared some 1,200 lines earlier. A
   * 6,000-character window happened to reach cable's `recordRevenue` call, and then the route
   * grew by a couple of dozen lines and this test failed for a change that had nothing to do
   * with what it asserts. A window that silently shrinks its own coverage is worse than a wrong
   * one: it can also stop covering an assertion without failing.
   *
   * The next top-level route registration is the real boundary, so use whichever of the two
   * comes first.
   */
  const explicit = routes.indexOf(endMarker, from);
  const nextRoute = routes.indexOf("\n  app.", from + 1);
  const bounds = [explicit, nextRoute].filter((i) => i > from);
  return routes.slice(from, bounds.length ? Math.min(...bounds) : routes.length);
}

describe("the fee is ADDED to a utility bill, never subtracted", () => {
  const cable = routeBody("api.transactions.cable.path", "api.transactions.electricity.path");
  const electricity = routeBody("api.transactions.electricity.path", "api.transactions.cable.path");

  it("cable debits base + fee", () => {
    // The expression, not a paraphrase: `addKobo`, and the total is what is debited.
    expect(cable).toContain("addKobo(toKobo(amount), toKobo(cableConvFee))");
    expect(cable).toMatch(/debitWallet\(wallet\.id,\s*cableTotal/);
  });

  it("electricity debits base + fee", () => {
    expect(electricity).toContain("addKobo(toKobo(amount), toKobo(elecConvFee))");
    expect(electricity).toMatch(/debitWallet\(wallet\.id,\s*elecTotal/);
  });

  it("neither route subtracts anything from the amount", () => {
    /*
     * `subKobo` is how a discount is applied elsewhere in this file. Its presence in
     * either of these handlers would mean the fee had been turned back into a discount —
     * the exact regression this suite exists to catch.
     */
    expect(cable).not.toContain("subKobo");
    expect(electricity).not.toContain("subKobo");
  });

  it("neither route consults the discount table", () => {
    // If these ever start quoting discounts, the client display has to change with them.
    // Failing here is the reminder.
    expect(cable).not.toContain("quoteDiscount");
    expect(cable).not.toContain("getDiscountRules");
    expect(electricity).not.toContain("quoteDiscount");
    expect(electricity).not.toContain("getDiscountRules");
  });

  it("computes in integer kobo rather than float naira", () => {
    // 2150 + 200 in floats is exact, but 2150.55 + 100.005 is not, and the fee and the
    // total are recorded as separate figures that have to reconcile.
    expect(cable).toContain("koboToNumber(");
    expect(electricity).toContain("koboToNumber(");
  });

  it("refunds the TOTAL, not the base, when delivery fails", () => {
    /*
     * The customer was debited base + fee. Refunding only the base would keep the fee for
     * a bill that never landed — a small silent overcharge on exactly the path where the
     * customer is already unhappy.
     */
    expect(cable).toContain("refundAmount: cableTotal");
    expect(electricity).toContain("refundAmount: elecTotal");
  });
});

describe("the fee is published so a client can state the total", () => {
  const handler = routeBody('app.get("/api/bills/utility-fee"', 'app.get("/api/admin');

  it("exposes the fee to authenticated customers", () => {
    // Per biller now: the endpoint takes kind + biller so the number it returns is the number
    // that will actually be debited for the biller the customer chose.
    expect(handler).toContain("computeUtilityConvenienceFee(kind, biller)");
    expect(handler).toContain("isAuthenticated");
    expect(handler).toContain("res.json({ fee })");
  });

  it("names the field `fee`, not `total`", () => {
    /*
     * The client posts the BASE amount and the server adds the fee. A response field
     * called `total` invites a client to post that instead, and the fee would be applied
     * twice — the customer paying ₦2,550 for a ₦2,150 package with a ₦200 fee.
     */
    expect(handler).not.toMatch(/res\.json\(\{\s*total/);
  });

  it("fails closed: no fee means 503, never a fee of zero", () => {
    /*
     * Reporting zero on error would let the sheet display a total lower than the debit —
     * precisely the defect this endpoint was added to remove. A client that cannot learn
     * the fee has to say so.
     */
    expect(handler).toContain("503");
    expect(handler).toContain("FEE_UNAVAILABLE");
    expect(handler).not.toMatch(/catch[\s\S]{0,200}res\.json\(\{\s*fee:\s*0\s*\}\)/);
  });
});

describe("dead discount kinds cannot reach a client", () => {
  it("declares only the kinds a purchase route actually applies", () => {
    expect([...APPLIED_DISCOUNT_KINDS]).toEqual(["airtime", "data"]);
    expect(isAppliedDiscountKind("airtime")).toBe(true);
    expect(isAppliedDiscountKind("data")).toBe(true);
    expect(isAppliedDiscountKind("cable")).toBe(false);
    expect(isAppliedDiscountKind("electricity")).toBe(false);
  });

  it("strips cable and electricity from what customers are served", () => {
    const stored = parseDiscountRules(
      JSON.stringify({
        airtime: { MTN: 2 },
        data: { "mtn-1.5gb-30": 20 },
        cable: { DSTV: 200 },
        electricity: { IKEJA: 50 },
      }),
    );
    // Still stored — this is a display boundary, not a migration.
    expect(stored.cable).toEqual({ DSTV: 200 });

    const served = customerFacingDiscountRules(stored);
    expect(served.airtime).toEqual({ MTN: 2 });
    expect(served.data).toEqual({ "mtn-1.5gb-30": 20 });
    // The two that no route honours.
    expect(served.cable).toBeUndefined();
    expect(served.electricity).toBeUndefined();
  });

  it("omits an empty table rather than serving an empty object", () => {
    // `rules.airtime = {}` would make a client render a discount section with nothing in
    // it, which reads as a broken screen rather than as "no offers".
    const served = customerFacingDiscountRules({ airtime: {}, data: { x: 5 } });
    expect(served.airtime).toBeUndefined();
    expect(served.data).toEqual({ x: 5 });
  });

  it("is what the customer endpoint actually calls", () => {
    const handler = routeBody('app.get("/api/billers/discounts"', 'app.get("/api/bills/utility-fee"');
    expect(handler).toContain("customerFacingDiscountRules(await getDiscountRules())");
  });

  it("still serves the unfiltered table to the admin editor", () => {
    // An operator has to be able to SEE a legacy cable value in order to understand why
    // it is being ignored. Hiding it from admin too would make the state unexplainable.
    const handler = routeBody('app.get("/api/admin/billers/discounts"', 'app.put("/api/admin/billers/discounts"');
    expect(handler).toContain("await getDiscountRules()");
    expect(handler).not.toContain("customerFacingDiscountRules");
  });
});

describe("the discount table still cannot express a markup", () => {
  /*
   * Re-pinned here, next to the fee, because this is the property that made the
   * confusion possible. Anyone who tries to fix a future "markup" request by putting a
   * negative number in this table should fail a test rather than ship a surcharge that
   * silently does nothing.
   */
  it("drops zero and negative rules", () => {
    const parsed = parseDiscountRules(JSON.stringify({ airtime: { MTN: 0, GLO: -5, AIRTEL: 3 } }));
    expect(parsed.airtime).toEqual({ AIRTEL: 3 });
  });

  it("only ever subtracts", () => {
    const quote = quoteDiscount({
      kind: "cable",
      faceValue: 2150,
      biller: "DSTV",
      planId: "padi",
      rules: { cable: { DSTV: 200 } },
    });
    // Still 1950 as a pure function — which is exactly why it must not be shown for
    // cable. The arithmetic is right; the kind is wrong.
    expect(quote.payable).toBe(1950);
    expect(quote.payable).toBeLessThan(quote.faceValue);
  });
});

describe("the fee reaches the ledger as its own figure", () => {
  it("records the cable fee as VAS revenue rather than folding it into the bill", () => {
    const cable = routeBody("api.transactions.cable.path", "api.transactions.electricity.path");
    // Folding it in would make the fee unauditable and unrefundable as a separate line.
    expect(cable).toContain("vas_convenience_fee");
  });
});
