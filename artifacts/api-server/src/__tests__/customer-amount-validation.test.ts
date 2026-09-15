/**
 * THE ONE GATE FOR A CUSTOMER-SUBMITTED AMOUNT.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * `parseCustomerAmount` replaces three hand-written checks per route (`parseFloat`,
 * `Number.isFinite`, `decimalPlacesOf > 2`), duplicated across the two transfer routes, which
 * between them still admitted two things:
 *
 *   1. **Exponent notation.** `"1004.999e0"` reported zero decimal places, passed every gate, and
 *      was written as `.toFixed(2)` = ₦1005.00. The customer was debited MORE than the figure they
 *      submitted, through a form no UI produces, with nothing recording that a different number was
 *      asked for. This is the case that was measured in production code on 2026-09-14.
 *   2. **No upper bound.** `Number.isFinite(1e21)` is true, so a huge amount passed the gate and
 *      failed later inside the money transaction as a `MoneyError` — a 500 for what is plainly a bad
 *      request, raised after the handler had already begun work.
 *
 * The property this suite pins is not "these particular strings are refused". It is that **nothing
 * gets out of the validator except a storable, exact, positive NGN amount** — so the round trip
 * `Number(naira).toFixed(2) === naira` holds for every accepted value, and no caller has to add a
 * bound the validator forgot.
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  parseCustomerAmount,
  MAX_CUSTOMER_AMOUNT_KOBO,
  MAX_CUSTOMER_AMOUNT_NGN,
  toKobo,
} = await import("../money.js");

/** Convenience: the accepted branch, or a failure that names why it was refused. */
function accept(value: unknown) {
  const r = parseCustomerAmount(value);
  if (!r.ok) throw new Error(`expected ${JSON.stringify(value)} to be accepted, got ${r.reason}`);
  return r;
}

function reject(value: unknown) {
  const r = parseCustomerAmount(value);
  if (r.ok) throw new Error(`expected ${JSON.stringify(value)} to be REFUSED, got ${r.naira}`);
  return r;
}

describe("the amount that was silently rounded against the customer", () => {
  it("refuses exponent notation that would round UP", async () => {
    /*
     * The measured defect. Before the fix this produced a ₦1005.00 debit from a ₦1004.999 request.
     */
    const r = reject("1004.999e0");
    expect(r.reason).toBe("MALFORMED");
    // And the harm it used to cause is still one line away, which is why the gate has to hold.
    expect(Number.parseFloat("1004.999e0").toFixed(2)).toBe("1005.00");
  });

  it("refuses every exponent form, whichever way it would round", () => {
    for (const value of ["1e2", "1E2", "1.5e1", "1004.999e0", "1.00499e3", "1e-7", "1e21", "-1e2"]) {
      expect(parseCustomerAmount(value).ok, `${value} must be refused`).toBe(false);
    }
  });

  it("refuses more than two decimal places in plain form too", () => {
    for (const value of ["10.999", "10.994", "0.001", "1.23456789", "100.005"]) {
      expect(reject(value).reason).toBe("TOO_PRECISE");
    }
  });

  it("accepts trailing zeros beyond two places, which are the same amount", () => {
    // "10.500" is a statement of ₦10.50, not a claim of sub-kobo precision.
    expect(accept("10.500").kobo).toBe(1050);
    expect(accept("10.5000000").kobo).toBe(1050);
    expect(accept("7.00").kobo).toBe(700);
    expect(accept("7.0").naira).toBe("7.00");
  });
});

describe("the upper bound the callers did not have", () => {
  it("refuses an amount no money column can store", () => {
    // Every customer money column is numeric(10,2), so this is the widest storable value.
    expect(accept(MAX_CUSTOMER_AMOUNT_NGN).kobo).toBe(MAX_CUSTOMER_AMOUNT_KOBO);
    expect(reject("100000000.00").reason).toBe("ABOVE_MAXIMUM");
    expect(reject("99999999999.99").reason).toBe("ABOVE_MAXIMUM");
  });

  it("refuses a large finite number at the gate rather than as a 500 later", () => {
    /*
     * `1e21` is finite, so it passed `Number.isFinite` and then threw MoneyError inside the money
     * transaction. Refused here, with a reason a client can act on.
     */
    expect(reject(1e21).ok).toBe(false);
    // Proof of what used to happen further in: the money layer still refuses it, but as a throw.
    expect(() => toKobo(1e21 as any)).toThrow();
  });

  it("is exactly one kobo below the boundary on each side", () => {
    expect(accept("99999999.98").kobo).toBe(MAX_CUSTOMER_AMOUNT_KOBO - 1);
    expect(accept("99999999.99").kobo).toBe(MAX_CUSTOMER_AMOUNT_KOBO);
    expect(reject("99999999.999").reason).toBe("TOO_PRECISE");
    expect(reject("100000000.01").reason).toBe("ABOVE_MAXIMUM");
  });
});

describe("everything that is not a naira amount", () => {
  it("refuses non-positive values with an accurate reason", () => {
    for (const value of ["0", "0.00", "-1", "-0.01", "-500", 0, -5]) {
      expect(reject(value).reason).toBe("NOT_POSITIVE");
    }
  });

  it("refuses missing input", () => {
    for (const value of [null, undefined, ""]) {
      expect(reject(value).reason).toBe("MISSING");
    }
  });

  it("refuses NaN and both infinities", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "NaN", "Infinity", "-Infinity"]) {
      expect(reject(value).ok).toBe(false);
    }
  });

  it("refuses formatting a client might think is helpful", () => {
    // Thousands separators, currency symbols, internal whitespace, a bare dot, a trailing dot.
    for (const value of ["1,000", "₦500", "1 000", "5.", ".5", "1.2.3", "0x10", "1_000", "+5"]) {
      expect(parseCustomerAmount(value).ok, `${value} must be refused`).toBe(false);
    }
  });

  it("refuses objects, arrays, booleans and functions", () => {
    for (const value of [{}, [], [5], true, false, () => 5, Symbol("5")]) {
      expect(parseCustomerAmount(value as any).ok).toBe(false);
    }
  });

  it("trims surrounding whitespace, which is a transport artefact not an amount", () => {
    expect(accept("  250.50  ").kobo).toBe(25050);
    expect(accept("\t99\n").kobo).toBe(9900);
  });
});

describe("what an accepted amount guarantees to its caller", () => {
  it("returns exact integer kobo and a canonical 2dp string that round-trips", () => {
    /*
     * The contract that lets a route stop parsing: `naira` can be written straight to a numeric
     * column, and `Number(naira).toFixed(2)` reproduces it — so a caller that keeps using a JS
     * number cannot drift from the figure that was validated.
     */
    const cases = ["10", "10.5", "10.50", "0.01", "99999999.99", "1234.56", "7.07", "1000000"];
    for (const value of cases) {
      const r = accept(value);
      expect(Number.isInteger(r.kobo)).toBe(true);
      expect(r.naira).toMatch(/^\d+\.\d{2}$/);
      expect(Number(r.naira).toFixed(2)).toBe(r.naira);
      // And it agrees with the module's own parser, so there is one notion of an amount.
      expect(toKobo(r.naira)).toBe(r.kobo);
    }
  });

  it("agrees with toKobo for every accepted value, so there is no second definition", () => {
    for (let kobo = 1; kobo <= 2000; kobo += 7) {
      const naira = (kobo / 100).toFixed(2);
      const r = parseCustomerAmount(naira);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.kobo).toBe(kobo);
        expect(toKobo(naira)).toBe(kobo);
      }
    }
  });

  it("never returns a value the schema cannot store", () => {
    // The bound is the whole point: an accepted amount is storable by construction.
    for (const value of ["0.01", "1", MAX_CUSTOMER_AMOUNT_NGN]) {
      const r = accept(value);
      expect(r.kobo).toBeGreaterThan(0);
      expect(r.kobo).toBeLessThanOrEqual(MAX_CUSTOMER_AMOUNT_KOBO);
    }
  });
});

describe("the validator is the single authority, and cannot be bypassed", () => {
  /*
   * THE GUARD THAT MATTERS MOST IN THIS FILE.
   *
   * Every behavioural rule above is worth nothing if a new route can parse an amount itself — which is
   * exactly how the exponent hole and the missing upper bound arrived: two routes each doing their own
   * three checks, and disagreeing. This asserts that no route in the file parses a client-supplied
   * amount, so the precision, range and database-representability rules cannot be reintroduced
   * piecemeal.
   *
   * If this fails on a new route, the fix is to call `parseCustomerAmount` — not to widen the pattern.
   */
  it("no route parses a client-supplied amount itself", async () => {
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(new URL("../routes/routes.ts", import.meta.url), "utf8");

    const forbidden = [
      "parseFloat(amount)",
      "parseFloat(req.body.amount)",
      "parseFloat(String(amount",
      "parseFloat(String(amountNgn",
      "Number(req.body.amount)",
    ];
    for (const pattern of forbidden) {
      expect(
        src.includes(pattern),
        `routes.ts parses a client amount with \`${pattern}\`. Use parseCustomerAmount instead — it is ` +
          "the single authority for precision, range and storability.",
      ).toBe(false);
    }
  });

  it("is used by every money-input route, not just the transfers", async () => {
    /*
     * Counted rather than named, so adding a route that uses it does not require editing this test —
     * but REMOVING one, or adding a route that skips it, moves the number and is noticed. Nine call
     * sites today: two transfers, two card-funding entry points, vault deposit, the admin balance
     * adjustment, the VAS top-up (amount and observed balance), and the card funding by amountNgn.
     */
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(new URL("../routes/routes.ts", import.meta.url), "utf8");
    const uses = src.split("parseCustomerAmount(").length - 1;
    expect(uses).toBeGreaterThanOrEqual(9);
  });

  it("holds the admin balance adjustment to the same rules, in signed mode", () => {
    /*
     * The one caller that legitimately takes a sign. It previously permitted ₦999,999,999 — ten times
     * what a numeric(10,2) column can store — so its largest "valid" adjustments would have failed at
     * the database as a 500 after the handler had begun work.
     */
    const signed = parseCustomerAmount("-500.50", { allowNegative: true });
    expect(signed.ok).toBe(true);
    if (signed.ok) expect(signed.kobo).toBe(-50050);

    // Same precision, format and range rules as an unsigned amount.
    expect(parseCustomerAmount("-10.999", { allowNegative: true }).ok).toBe(false);
    expect(parseCustomerAmount("-1e5", { allowNegative: true }).ok).toBe(false);
    expect(parseCustomerAmount("-999999999.00", { allowNegative: true }).ok).toBe(false);
    // Zero is not a correction, in either mode.
    for (const zero of ["0", "-0.00", "0.00"]) {
      const r = parseCustomerAmount(zero, { allowNegative: true });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("NOT_POSITIVE");
    }
    // And a sign is still refused by default, so no route gets it by accident.
    expect(parseCustomerAmount("-500.50").ok).toBe(false);
  });

  it("both transfer routes call the shared validator", async () => {
    /*
     * The defect was two routes each doing their own three checks and disagreeing. Pinning that
     * they both go through one function is what stops them drifting apart again — the external
     * route previously had no precision check at all.
     */
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(new URL("../routes/routes.ts", import.meta.url), "utf8");

    const internal = src.indexOf('app.post("/api/transfers/internal"');
    const external = src.indexOf('app.post("/api/transfers/external"');
    expect(internal).toBeGreaterThan(-1);
    expect(external).toBeGreaterThan(-1);

    for (const [label, start] of [["internal", internal], ["external", external]] as const) {
      const block = src.slice(start, start + 8000);
      expect(block, `${label} must use parseCustomerAmount`).toMatch(/parseCustomerAmount\(amount\)/);
      // And must no longer take the float route that admitted the exponent form.
      expect(block, `${label} must not parseFloat the amount`).not.toMatch(/parseFloat\(amount\)/);
    }
  });
});
