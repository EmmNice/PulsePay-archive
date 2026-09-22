/**
 * The SureGifts client: the verdict classifier, the order reference, and redaction.
 *
 * ## What this suite is protecting
 *
 * Three properties, each with a specific way of going wrong that has precedent in this repo.
 *
 * **The classifier must be total.** Every reply — unknown status, missing status, unparseable body,
 * bare 401 — has to land somewhere, and everything it cannot read has to land on INDETERMINATE. The
 * alternative is a default of "failed", which refunds a customer who is holding a live voucher. This
 * is the same discipline `classifyVtpass` is held to, for the same reason.
 *
 * **The order reference must be stable and unique.** It is minted once, persisted before the order
 * call and used to requery. `vtpass.ts` records what happens when a provider reference is recomputed
 * instead of stored; for a voucher the failure is paying twice for one gift card.
 *
 * **The voucher code and PIN must never leave this module in anything loggable.** They are a bearer
 * instrument. `redactOrder` is the one function that exists to be called before an order is written
 * to a log or an events table, and if it ever passes a code through, the leak is everywhere at once.
 *
 * No network. The classifier is a pure function over an envelope, which is exactly why it was written
 * as one.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * The module reads credentials through `paymentConfig` getters at CALL time, not import time, so the
 * environment can be set per test. A connection string is stubbed because the config module's import
 * graph reaches the db layer; nothing here opens a socket.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  classifySuregifts,
  suregiftsOrderReference,
  isSuregiftsOrderReference,
  redactOrder,
  redactVoucher,
  suregiftsTimeoutMs,
} = await import("../suregifts");
const { paymentConfig } = await import("../payment/config/PaymentConfig");

/** A `COMPLETED` download order carrying one usable voucher. */
const issuedEnvelope = {
  data: {
    orderNumber: "002104",
    reference: "VCH-41-A1B2C3",
    status: "COMPLETED",
    vouchers: [
      {
        value: 5000,
        expiryDate: "2027-08-14T19:53:26.320451Z",
        /*
         * A distinctive PIN, not the docs' `0000`.
         *
         * The absence assertions below search the redacted JSON for this string, and `0000` is a
         * substring of the serial `300002722` — so the leak test passed for the wrong reason and then
         * failed for the wrong reason. A PIN that cannot occur incidentally is the only kind worth
         * asserting the absence of.
         */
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
    /*
     * A completed order with nothing in it is a contradiction, and the customer has already been
     * debited. Trusting the status word would show them a gift card with no code in it; the honest
     * answer is that we do not know yet, so the reconciler keeps the row.
     */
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
    /*
     * A download order with PROCESSING carries no `vouchers` array at all — the docs are explicit.
     * That absence is a promise to be requeried, not a missing voucher to refund.
     */
    const v = classifySuregifts(200, {
      data: { orderNumber: "002105", reference: "VCH-41-A1B2C3", status: "PROCESSING" },
      statusCode: "00",
      message: "Successful",
    });
    expect(v.verdict).toBe("PENDING");
  });

  it("reads PARTIALLY_COMPLETED as PENDING — the most consequential line in the table", () => {
    /*
     * Some vouchers issued, some not, against a single wallet debit. ISSUED would commit a charge for
     * a quantity we did not receive; FAILED would refund a customer holding live vouchers. Neither is
     * acceptable, so it goes to the reconciler. (The purchase path orders quantity 1, which is what
     * makes this nearly unreachable rather than merely rare.)
     */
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
    // The transport hands `{}` for an unreadable body, but a null must not be able to crash the
    // classifier either: this runs on the path where a customer's money is already gone.
    expect(() => classifySuregifts(500, null)).not.toThrow();
    expect(classifySuregifts(500, null).verdict).toBe("INDETERMINATE");
  });
});

describe("the classifier distinguishes our misconfiguration from their decline", () => {
  it.each([401, 403])("reads HTTP %s as NO_ATTEMPT", (status) => {
    /*
     * NO_ATTEMPT rather than FAILED, and the distinction is operational: a declined order is a
     * customer's problem and nobody should be paged, whereas this means the integration itself is
     * broken and somebody should be.
     */
    const v = classifySuregifts(status, null);
    expect(v.verdict).toBe("NO_ATTEMPT");
  });

  it("names the IP allowlist, because that is the cause nobody guesses", () => {
    /*
     * The provider enforces an allowed-IP list. A correct key pair still fails from an unlisted
     * egress address, and every call fails identically — which reads exactly like bad credentials
     * and costs an afternoon. Readiness cannot detect it, so the verdict says it.
     */
    const v = classifySuregifts(403, null);
    expect(v.reason).toMatch(/allowed[- ]IP|allowlist/i);
    expect(v.reason).toMatch(/credential/i);
  });

  it("treats 'no order under this reference' as FAILED on a requery only", () => {
    /*
     * The one case where absence is informative. We minted the reference and sent it, so if the
     * provider has no order under it on requery, no order was created and a refund is safe.
     *
     * The same code on a CREATE response means something else, and guessing would be worse than
     * parking it — so the flag is the caller's to pass, and the create path never does.
     */
    const notFound = { statusCode: "04", message: "Order not found" };
    expect(classifySuregifts(200, notFound as never, { requery: true }).verdict).toBe("FAILED");
    expect(classifySuregifts(200, notFound as never).verdict).toBe("INDETERMINATE");
  });

  it.each([
    ["FAILED", "FAILED"],
    ["CANCELED", "FAILED"],
  ])("reads a stated %s as %s", (status, expected) => {
    const v = classifySuregifts(200, { data: { status }, statusCode: "00" } as never);
    expect(v.verdict).toBe(expected);
  });

  it("is case- and whitespace-insensitive about the status word", () => {
    // Providers change casing without announcing it, and a verdict that flips on " completed " is a
    // verdict that turns a working integration into a refund queue.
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
    /*
     * The random tail is what allows a legitimate second attempt against a refunded first one. The
     * provider treats `reference` as unique and would otherwise return the FIRST order's vouchers
     * for the second attempt — a customer charged twice and given one gift card.
     */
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
    /*
     * Dropped rather than masked. A masked code still leaks length and prefix, and nothing downstream
     * has a reason to know either — the serial already identifies the voucher for support.
     */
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
    // And it keeps what forensics needs: our reference, their order number, the status.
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
    /*
     * Their integration guide asks for 10–30s, "shorter for GETs". The asymmetry matters more than
     * the numbers: a slow GET can be retried freely because it changes nothing, whereas aborting a
     * POST /v2/orders tells us nothing about whether an order was created.
     */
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
    /*
     * The two hosts differ by a `staging-` prefix only, which is why `isLive` compares the whole
     * hostname. A `startsWith`/`endsWith` test would read staging as live, and a deployment that
     * reports itself as live while talking to staging is worse than one that is simply unset.
     */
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
    /*
     * Unlike VTpass, where the credential is chosen by verb and a partial set still vends, this
     * provider needs the pair on every single call. One key is not a degraded integration, it is a
     * non-functioning one.
     */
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
  /*
   * Comments stripped before matching.
   *
   * The module's own docblock explains at length why the recipients endpoint is not used, which means
   * it necessarily contains the path it is forbidden to call. Asserting over raw source would make the
   * explanation the violation — the same reason `no-vendor-names-in-ui.test.ts` strips comments before
   * sweeping for vendor names.
   */
  const source = readFileSync(join(import.meta.dirname, "..", "suregifts.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("never calls the recipients endpoint", () => {
    /*
     * `POST /v2/orders/recipients` emails each voucher itself, from the provider's domain, with the
     * provider's branding and template. It is the more convenient endpoint and it is the one thing a
     * white label cannot use — the customer would receive a gift card from a company they have never
     * heard of, for a purchase they made inside PulsePay, with a code in an email we cannot revoke.
     *
     * Asserted as an ABSENCE of the path, so adding it fails rather than passing quietly.
     */
    expect(source).not.toContain("/v2/orders/recipients");
  });

  it("never supplies a preferred voucher PIN", () => {
    /*
     * The API accepts one and generates a random PIN when it is omitted. A PulsePay-chosen PIN would
     * either be a constant — every voucher we ever sell openable with the same four digits — or
     * derived from something we hold, and therefore guessable from data we might leak elsewhere.
     */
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
