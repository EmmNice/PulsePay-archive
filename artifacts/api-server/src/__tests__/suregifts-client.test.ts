import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  classifySuregifts,
  suregiftsOrderReference,
  isSuregiftsOrderReference,
  redactOrder,
  redactVoucher,
  suregiftsTimeoutMs,
  isAmountAllowedForProduct,
  catalogue,
} = await import("../suregifts");
const { paymentConfig } = await import("../payment/config/PaymentConfig");

const issuedEnvelope = {
  data: {
    orderNumber: "002104",
    reference: "VCH-41-A1B2C3",
    status: "COMPLETED",
    vouchers: [
      {
        value: 5000,
        expiryDate: "2027-08-14T19:53:26.320451Z",
        pin: "4821",
        code: "262256943944",
        serial: 300002722,
      },
    ],
  },
  statusCode: "00",
  message: "Successful",
};

describe("the classifier commits only when a voucher actually exists", () => {
  it("reads COMPLETED with a code as ISSUED", () => {
    const v = classifySuregifts(200, issuedEnvelope);
    expect(v.verdict).toBe("ISSUED");
    expect(v.statusCode).toBe("00");
    expect(v.order?.vouchers?.[0]?.code).toBe("262256943944");
  });

  it("refuses to read COMPLETED with an EMPTY voucher list as issued", () => {
    const v = classifySuregifts(200, {
      ...issuedEnvelope,
      data: { ...issuedEnvelope.data, vouchers: [] },
    });
    expect(v.verdict).toBe("INDETERMINATE");
    expect(v.reason).toMatch(/no voucher code/i);
  });

  it("refuses a voucher whose code is missing or blank", () => {
    for (const vouchers of [[{ value: 5000, serial: 1 }], [{ value: 5000, code: "" }]]) {
      const v = classifySuregifts(200, {
        ...issuedEnvelope,
        data: { ...issuedEnvelope.data, vouchers },
      } as never);
      expect(v.verdict, JSON.stringify(vouchers)).toBe("INDETERMINATE");
    }
  });
});

describe("the classifier never refunds on a maybe", () => {
  it("reads PROCESSING as PENDING, not as a failure", () => {
    const v = classifySuregifts(200, {
      data: { orderNumber: "002105", reference: "VCH-41-A1B2C3", status: "PROCESSING" },
      statusCode: "00",
      message: "Successful",
    });
    expect(v.verdict).toBe("PENDING");
  });

  it("reads PARTIALLY_COMPLETED as PENDING — the most consequential line in the table", () => {
    const v = classifySuregifts(200, {
      data: { reference: "VCH-41-A1B2C3", status: "PARTIALLY_COMPLETED", vouchers: [] },
      statusCode: "00",
    });
    expect(v.verdict).toBe("PENDING");
  });

  it.each([
    ["an unknown order status", { data: { status: "SOMETHING_NEW" }, statusCode: "00" }],
    ["no order status", { data: { reference: "VCH-1-AAAAAA" }, statusCode: "00" }],
    ["no data at all", { statusCode: "00" }],
    ["an empty envelope, as an unparseable body produces", {}],
    ["a non-00 code with no recognisable status", { statusCode: "91", message: "Try again" }],
    ["a 500 with nothing in it", {}],
  ])("parks %s as INDETERMINATE", (_label, envelope) => {
    expect(classifySuregifts(200, envelope as never).verdict).toBe("INDETERMINATE");
  });

  it("is total — a null envelope still yields a verdict rather than throwing", () => {
    expect(() => classifySuregifts(500, null)).not.toThrow();
    expect(classifySuregifts(500, null).verdict).toBe("INDETERMINATE");
  });
});

describe("the classifier distinguishes our misconfiguration from their decline", () => {
  it.each([401, 403])("reads HTTP %s as NO_ATTEMPT", (status) => {
    const v = classifySuregifts(status, null);
    expect(v.verdict).toBe("NO_ATTEMPT");
  });

  it("names the IP allowlist, because that is the cause nobody guesses", () => {
    const v = classifySuregifts(403, null);
    expect(v.reason).toMatch(/allowed[- ]IP|allowlist/i);
    expect(v.reason).toMatch(/credential/i);
  });

  it("treats 40 — the documented 'Order not found' — as FAILED on a requery only", () => {
    const notFound = { statusCode: "40", message: "Order not found" };
    expect(classifySuregifts(200, notFound as never, { requery: true }).verdict).toBe("FAILED");
    expect(classifySuregifts(200, notFound as never).verdict).toBe("INDETERMINATE");
  });

  it("reads 04 on a create as PENDING, because a duplicate reference means the order EXISTS", () => {
    const dup = { statusCode: "04", message: "Duplicate reference" };
    const v = classifySuregifts(200, dup as never);
    expect(v.verdict).toBe("PENDING");
    expect(v.reason).toMatch(/do NOT.*refund|requery/i);
  });

  it("lets the message break the 04 tie on a requery, in whichever direction it points", () => {
    expect(
      classifySuregifts(200, { statusCode: "04", message: "Order not found" } as never, {
        requery: true,
      }).verdict,
    ).toBe("FAILED");
    expect(
      classifySuregifts(200, { statusCode: "04", message: "Duplicate reference" } as never, {
        requery: true,
      }).verdict,
    ).toBe("PENDING");
  });

  it("parks an uncorroborated 04 on a requery rather than guessing between opposite actions", () => {
    const v = classifySuregifts(200, { statusCode: "04", message: "" } as never, {
      requery: true,
    });
    expect(v.verdict).toBe("INDETERMINATE");
    expect(v.reason).toMatch(/ambiguous/i);
  });

  it("never returns FAILED for an 04 that was not corroborated", () => {
    for (const message of ["", "Duplicate reference", "duplicate", "something unexpected", "04"]) {
      for (const requery of [true, false]) {
        const v = classifySuregifts(200, { statusCode: "04", message } as never, { requery });
        expect(v.verdict, `04 / "${message}" / requery=${requery}`).not.toBe("FAILED");
      }
    }
  });

  it("reads 02 as an empty FLOAT — safe to refund, and an operator emergency", () => {
    const v = classifySuregifts(200, {
      statusCode: "02",
      message: "Insufficient wallet balance",
    } as never);
    expect(v.verdict).toBe("NO_ATTEMPT");
    expect(v.floatExhausted).toBe(true);
    expect(v.reason).toMatch(/float/i);
    expect(v.reason).toMatch(/customer must NOT be told|not be told/i);
  });

  it("does not set floatExhausted for anything else", () => {
    for (const statusCode of ["00", "01", "04", "10", "24", "27", "28", "40"]) {
      expect(
        classifySuregifts(200, { statusCode, message: "x" } as never).floatExhausted,
        statusCode,
      ).toBeFalsy();
    }
  });

  it.each([
    ["01", "malformed"],
    ["10", "amount"],
    ["27", "product code"],
    ["28", "not currently available"],
  ])("reads %s as NO_ATTEMPT so the customer is refunded at once", (statusCode, phrase) => {
    const v = classifySuregifts(200, { statusCode, message: "" } as never);
    expect(v.verdict).toBe("NO_ATTEMPT");
    expect(v.reason.toLowerCase()).toContain(phrase.toLowerCase());
  });

  it("reads 24 — their server error — as INDETERMINATE, never FAILED", () => {
    const v = classifySuregifts(200, { statusCode: "24", message: "Server error" } as never);
    expect(v.verdict).toBe("INDETERMINATE");
    expect(v.reason).toMatch(/requeried|requery/i);
  });

  it("reads HTTP 500 as INDETERMINATE, because a 500 can follow a created order", () => {
    const v = classifySuregifts(500, null);
    expect(v.verdict).toBe("INDETERMINATE");
    expect(v.reason).toMatch(/does NOT establish/i);
  });

  it("keeps a voucher we are holding even if the envelope carries an odd status code", () => {
    const v = classifySuregifts(200, {
      statusCode: "24",
      message: "Server error",
      data: {
        status: "COMPLETED",
        reference: "VCH-1-ABC123",
        vouchers: [{ code: "262256943944", pin: "4821", serial: 300002722, value: 500 }],
      },
    } as never);
    expect(v.verdict).toBe("ISSUED");
  });

  it("is total: every documented code lands on a verdict, and unknown codes are parked", () => {
    for (const statusCode of ["00", "01", "02", "04", "10", "24", "27", "28", "40", "99", "XX"]) {
      const v = classifySuregifts(200, { statusCode, message: "" } as never);
      expect(
        ["ISSUED", "PENDING", "FAILED", "NO_ATTEMPT", "INDETERMINATE"],
        statusCode,
      ).toContain(v.verdict);
    }
    expect(classifySuregifts(200, { statusCode: "99", message: "" } as never).verdict).toBe(
      "INDETERMINATE",
    );
  });

  it.each([
    ["FAILED", "FAILED"],
    ["CANCELED", "FAILED"],
  ])("reads a stated %s as %s", (status, expected) => {
    const v = classifySuregifts(200, { data: { status }, statusCode: "00" } as never);
    expect(v.verdict).toBe(expected);
  });

  it("is case- and whitespace-insensitive about the status word", () => {
    const v = classifySuregifts(200, {
      ...issuedEnvelope,
      data: { ...issuedEnvelope.data, status: " completed " },
    });
    expect(v.verdict).toBe("ISSUED");
  });
});

describe("the order reference", () => {
  it("is shaped so it can be validated before being used to requery", () => {
    const ref = suregiftsOrderReference(41);
    expect(ref).toMatch(/^VCH-41-[A-Z0-9]{6}$/);
    expect(isSuregiftsOrderReference(ref)).toBe(true);
  });

  it("carries the transaction id, so one glance ties a provider order to a ledger row", () => {
    expect(suregiftsOrderReference(90210)).toMatch(/^VCH-90210-/);
  });

  it("differs between calls for the same transaction", () => {
    const refs = new Set(Array.from({ length: 200 }, () => suregiftsOrderReference(7)));
    expect(refs.size).toBeGreaterThan(190);
  });

  it("rejects anything that is not one of ours", () => {
    for (const bad of [
      "",
      "VCH-",
      "VCH-41",
      "VCH-41-abc123",
      "VCH-x-ABCDEF",
      "002104",
      null,
      undefined,
      42,
    ]) {
      expect(isSuregiftsOrderReference(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("redaction — the voucher code and PIN must not be loggable", () => {
  it("drops the code and the PIN entirely", () => {
    const redacted = redactVoucher(issuedEnvelope.data.vouchers[0]!);
    expect(redacted).not.toHaveProperty("code");
    expect(redacted).not.toHaveProperty("pin");
    expect(JSON.stringify(redacted)).not.toContain("262256943944");
    expect(JSON.stringify(redacted)).not.toContain("4821");
  });

  it("keeps the serial, which identifies a voucher without being able to spend it", () => {
    expect(redactVoucher(issuedEnvelope.data.vouchers[0]!).serial).toBe(300002722);
  });

  it("reports whether a code was present, so a log can still say what happened", () => {
    const redacted = redactVoucher(issuedEnvelope.data.vouchers[0]!);
    expect(redacted.hasCode).toBe(true);
    expect(redacted.hasPin).toBe(true);
    expect(redactVoucher({ value: 1 }).hasCode).toBe(false);
  });

  it("redacts a whole order safely enough to stringify into a log line", () => {
    const json = JSON.stringify(redactOrder(issuedEnvelope.data));
    expect(json).not.toContain("262256943944");
    expect(json).toContain("VCH-41-A1B2C3");
    expect(json).toContain("002104");
    expect(json).toContain("COMPLETED");
  });

  it("survives a null order", () => {
    expect(redactOrder(null)).toBeNull();
  });
});

describe("deadlines follow the provider's own guidance", () => {
  it("gives a write longer than a read", () => {
    expect(suregiftsTimeoutMs("POST")).toBeGreaterThan(suregiftsTimeoutMs("GET"));
    expect(suregiftsTimeoutMs("GET")).toBeGreaterThanOrEqual(10_000);
    expect(suregiftsTimeoutMs("POST")).toBeLessThanOrEqual(60_000);
  });
});

describe("the environment is derived from the host, not from a flag", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.SUREGIFTS_BASE_URL;
    delete process.env.PROVIDER_ENV;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("treats the staging host as NOT live", () => {
    process.env.SUREGIFTS_BASE_URL = "https://staging-onlinebusiness.suregifts.com";
    expect(paymentConfig.suregifts.isLive).toBe(false);
  });

  it("treats the production host as live", () => {
    process.env.SUREGIFTS_BASE_URL = "https://onlinebusiness.suregifts.com";
    expect(paymentConfig.suregifts.isLive).toBe(true);
  });

  it("is not live for an unparseable or unset base url", () => {
    process.env.SUREGIFTS_BASE_URL = "not a url";
    expect(paymentConfig.suregifts.isLive).toBe(false);
  });

  it("requires BOTH halves of the Basic auth pair to count as configured", () => {
    delete process.env.SUREGIFTS_PUBLIC_KEY;
    delete process.env.SUREGIFTS_SECRET_KEY;
    expect(paymentConfig.suregifts.enabled).toBe(false);

    process.env.SUREGIFTS_PUBLIC_KEY = "pk_test_x";
    expect(paymentConfig.suregifts.enabled).toBe(false);

    process.env.SUREGIFTS_SECRET_KEY = "sk_test_x";
    expect(paymentConfig.suregifts.enabled).toBe(true);
  });
});

describe("white label — the module cannot deliver on the provider's behalf", () => {
  const source = readFileSync(join(import.meta.dirname, "..", "suregifts.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("never calls the recipients endpoint", () => {
    expect(source).not.toContain("/v2/orders/recipients");
  });

  it("never supplies a preferred voucher PIN", () => {
    const createOrderBody = source.slice(
      source.indexOf("export async function createOrder"),
      source.indexOf("export async function getOrder"),
    );
    expect(createOrderBody).not.toMatch(/\bpin:/);
  });

  it("orders exactly one voucher, so PARTIALLY_COMPLETED stays unreachable", () => {
    const createOrderBody = source.slice(
      source.indexOf("export async function createOrder"),
      source.indexOf("export async function getOrder"),
    );
    expect(createOrderBody).toContain("quantity: 1");
  });
});

describe("amounts are checked against the product BEFORE anybody is debited", () => {
  const fixed = { code: "SGF_4", name: "Fixed", currency: "NGN", denominations: [1000, 2000, 5000] };
  const ranged = { code: "SGF_9", name: "Ranged", currency: "NGN", minValue: 500, maxValue: 100000 };

  it("accepts an exact denomination", () => {
    expect(isAmountAllowedForProduct(fixed, 2000).ok).toBe(true);
  });

  it("accepts anything inside a min/max range", () => {
    expect(isAmountAllowedForProduct(ranged, 750).ok).toBe(true);
    expect(isAmountAllowedForProduct(ranged, 500).ok).toBe(true);
    expect(isAmountAllowedForProduct(ranged, 100000).ok).toBe(true);
  });

  it("rejects outside the range, and says what the range was", () => {
    const v = isAmountAllowedForProduct(ranged, 250);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("500");
  });

  it("rejects an off-denomination amount when that is the only constraint", () => {
    const v = isAmountAllowedForProduct(fixed, 1500);
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/denomination/i);
  });

  it("rejects zero, negative and non-finite amounts", () => {
    for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isAmountAllowedForProduct(ranged, bad).ok, String(bad)).toBe(false);
    }
  });

  it("refuses to sell a foreign-currency product for a naira figure", () => {
    const usd = { code: "SGF_USD", currency: "USD", minValue: 1, maxValue: 500 };
    const v = isAmountAllowedForProduct(usd, 100, "NGN");
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/USD/);
  });

  it("allows an unconstrained product through, but marks it unverified", () => {
    const v = isAmountAllowedForProduct({ code: "SGF_X", currency: "NGN" }, 3000);
    expect(v.ok).toBe(true);
    expect(v.verified).toBe(false);
  });
});

describe("the catalogue pages, because one call silently truncates at 500", () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.SUREGIFTS_PUBLIC_KEY = "pk_test_x";
    process.env.SUREGIFTS_SECRET_KEY = "sk_test_x";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.SUREGIFTS_PUBLIC_KEY;
    delete process.env.SUREGIFTS_SECRET_KEY;
  });

  function serve(total: number) {
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      const skip = Number(new URL(String(url)).searchParams.get("Skip") ?? "0");
      const limit = Number(new URL(String(url)).searchParams.get("Limit") ?? "500");
      const page = Array.from({ length: Math.max(0, Math.min(limit, total - skip)) }, (_, i) => ({
        code: `P${skip + i}`,
        name: `Product ${skip + i}`,
      }));
      return {
        status: 200,
        text: async () => JSON.stringify({ data: page, statusCode: "00", message: "Successful" }),
      };
    }) as any;
    return urls;
  }

  it("asks for the documented maximum page size and starts at zero", () => {
    const urls = serve(10);
    return catalogue().then(() => {
      expect(urls[0]).toContain("Limit=500");
      expect(urls[0]).toContain("Skip=0");
    });
  });

  it("returns every product across pages, not just the first 500", async () => {
    serve(1200);
    const { products, truncated } = await catalogue();
    expect(products).toHaveLength(1200);
    expect(truncated).toBe(false);
    expect(products[1199]?.code).toBe("P1199");
  });

  it("stops on a short page rather than making a pointless extra request", async () => {
    const urls = serve(499);
    const { products } = await catalogue();
    expect(products).toHaveLength(499);
    expect(urls).toHaveLength(1);
  });

  it("makes exactly one extra request when the total is an exact multiple of the page size", async () => {
    const urls = serve(500);
    const { products } = await catalogue();
    expect(products).toHaveLength(500);
    expect(urls).toHaveLength(2);
  });

  it("passes CountryCode through when given", async () => {
    const urls = serve(1);
    await catalogue({ countryCode: "NG" });
    expect(urls[0]).toContain("CountryCode=NG");
  });

  it("stops paging on an error rather than looping into it", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return { status: 401, text: async () => "Unauthorized" };
    }) as any;
    const { products, httpStatus } = await catalogue();
    expect(products).toHaveLength(0);
    expect(httpStatus).toBe(401);
    expect(urls).toHaveLength(1);
  });

  it("is bounded, so a provider that ignores Skip cannot spin for ever", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      const page = Array.from({ length: 500 }, (_, i) => ({ code: `X${i}` }));
      return {
        status: 200,
        text: async () => JSON.stringify({ data: page, statusCode: "00", message: "ok" }),
      };
    }) as any;
    const { truncated } = await catalogue();
    expect(truncated).toBe(true);
    expect(calls).toBeLessThanOrEqual(20);
  });
});
