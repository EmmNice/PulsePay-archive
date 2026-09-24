import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  parseCustomerAmount,
  MAX_CUSTOMER_AMOUNT_KOBO,
  MAX_CUSTOMER_AMOUNT_NGN,
  toKobo,
} = await import("../money.js");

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
    const r = reject("1004.999e0");
    expect(r.reason).toBe("MALFORMED");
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
    expect(accept("10.500").kobo).toBe(1050);
    expect(accept("10.5000000").kobo).toBe(1050);
    expect(accept("7.00").kobo).toBe(700);
    expect(accept("7.0").naira).toBe("7.00");
  });
});

describe("the upper bound the callers did not have", () => {
  it("refuses an amount no money column can store", () => {
    expect(accept(MAX_CUSTOMER_AMOUNT_NGN).kobo).toBe(MAX_CUSTOMER_AMOUNT_KOBO);
    expect(reject("100000000.00").reason).toBe("ABOVE_MAXIMUM");
    expect(reject("99999999999.99").reason).toBe("ABOVE_MAXIMUM");
  });

  it("refuses a large finite number at the gate rather than as a 500 later", () => {
    expect(reject(1e21).ok).toBe(false);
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
    const cases = ["10", "10.5", "10.50", "0.01", "99999999.99", "1234.56", "7.07", "1000000"];
    for (const value of cases) {
      const r = accept(value);
      expect(Number.isInteger(r.kobo)).toBe(true);
      expect(r.naira).toMatch(/^\d+\.\d{2}$/);
      expect(Number(r.naira).toFixed(2)).toBe(r.naira);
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
    for (const value of ["0.01", "1", MAX_CUSTOMER_AMOUNT_NGN]) {
      const r = accept(value);
      expect(r.kobo).toBeGreaterThan(0);
      expect(r.kobo).toBeLessThanOrEqual(MAX_CUSTOMER_AMOUNT_KOBO);
    }
  });
});

describe("the validator is the single authority, and cannot be bypassed", () => {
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
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(new URL("../routes/routes.ts", import.meta.url), "utf8");
    const uses = src.split("parseCustomerAmount(").length - 1;
    expect(uses).toBeGreaterThanOrEqual(9);
  });

  it("holds the admin balance adjustment to the same rules, in signed mode", () => {
    const signed = parseCustomerAmount("-500.50", { allowNegative: true });
    expect(signed.ok).toBe(true);
    if (signed.ok) expect(signed.kobo).toBe(-50050);

    expect(parseCustomerAmount("-10.999", { allowNegative: true }).ok).toBe(false);
    expect(parseCustomerAmount("-1e5", { allowNegative: true }).ok).toBe(false);
    expect(parseCustomerAmount("-999999999.00", { allowNegative: true }).ok).toBe(false);
    for (const zero of ["0", "-0.00", "0.00"]) {
      const r = parseCustomerAmount(zero, { allowNegative: true });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("NOT_POSITIVE");
    }
    expect(parseCustomerAmount("-500.50").ok).toBe(false);
  });

  it("both transfer routes call the shared validator", async () => {
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(new URL("../routes/routes.ts", import.meta.url), "utf8");

    const internal = src.indexOf('app.post("/api/transfers/internal"');
    const external = src.indexOf('app.post("/api/transfers/external"');
    expect(internal).toBeGreaterThan(-1);
    expect(external).toBeGreaterThan(-1);

    for (const [label, start] of [["internal", internal], ["external", external]] as const) {
      const block = src.slice(start, start + 8000);
      expect(block, `${label} must use parseCustomerAmount`).toMatch(/parseCustomerAmount\(amount\)/);
      expect(block, `${label} must not parseFloat the amount`).not.toMatch(/parseFloat\(amount\)/);
    }
  });
});
