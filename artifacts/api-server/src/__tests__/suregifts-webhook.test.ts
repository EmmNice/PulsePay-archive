/**
 * Inbound gift-card webhook verification.
 *
 * ## What is at stake
 *
 * `ORDER_UPDATED` carries voucher codes and a terminal order status. If a forged one is accepted, an
 * attacker can mark an order COMPLETED and hand themselves codes of their choosing, or mark a real
 * order FAILED and trigger a refund on a voucher they keep. So the signature is not a formality on
 * the way to the interesting code — it is the only thing separating the two.
 *
 * The tests below are written around the specific ways HMAC verification is got wrong in practice:
 * hashing a re-serialised body, comparing with `===`, comparing case-sensitively, crashing on a
 * length mismatch, and accepting a request when the secret is not configured at all.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "crypto";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  verifySuregiftsWebhookSignature,
  parseSuregiftsWebhook,
  suregiftsWebhookIdempotencyKey,
  SUREGIFTS_SIGNATURE_HEADER,
  WEBHOOK_TERMINAL_STATUSES,
} = await import("../suregiftsWebhook");

const SECRET = "whsec_test_abc123";

/** The provider's recipe: HMAC-SHA-512 over the raw bytes, lowercase hex. */
function sign(body: string, secret = SECRET): string {
  return crypto.createHmac("sha512", Buffer.from(secret, "utf8")).update(Buffer.from(body, "utf8")).digest("hex");
}

/*
 * Deliberately formatted the way a provider would send it rather than the way `JSON.stringify` would
 * produce it — indented, with `500.00` as a trailing-zero decimal. Both are lost by a parse/stringify
 * round trip, which is exactly the bug the raw-body test below is for.
 */
const ORDER_BODY = `{
  "type": "ORDER_UPDATED",
  "data": {
    "orderNumber": "169761",
    "reference": "VCH-41-A1B2C3",
    "status": "COMPLETED",
    "vouchers": [
      {
        "value": 500.00,
        "expiryDate": "2027-12-15T08:54:42.1194851",
        "pin": "4821",
        "code": "729936755277",
        "serial": 100001,
        "status": null,
        "firstName": null,
        "lastName": null,
        "email": null
      }
    ]
  }
}`;

describe("signature verification", () => {
  beforeEach(() => {
    process.env.SUREGIFTS_WEBHOOK_SECRET = SECRET;
  });
  afterEach(() => {
    delete process.env.SUREGIFTS_WEBHOOK_SECRET;
  });

  it("accepts a correctly signed body", () => {
    const v = verifySuregiftsWebhookSignature(Buffer.from(ORDER_BODY, "utf8"), sign(ORDER_BODY));
    expect(v.valid).toBe(true);
  });

  it("accepts an uppercase hex signature, because case is not a security property", () => {
    // Their docs call this out explicitly as a common integration failure.
    const v = verifySuregiftsWebhookSignature(ORDER_BODY, sign(ORDER_BODY).toUpperCase());
    expect(v.valid).toBe(true);
  });

  it("rejects a body that has been parsed and re-stringified", () => {
    /*
     * THE classic failure. `JSON.parse` then `JSON.stringify` changes the bytes — indentation
     * collapses and `500.00` becomes `500` — so the signature over the original no longer matches.
     * This test exists to prove the module compares against the bytes it was given and never
     * re-serialises internally.
     */
    const reserialised = JSON.stringify(JSON.parse(ORDER_BODY));
    expect(reserialised).not.toBe(ORDER_BODY);
    const v = verifySuregiftsWebhookSignature(reserialised, sign(ORDER_BODY));
    expect(v.valid).toBe(false);
  });

  it("rejects a signature made with the wrong secret", () => {
    const v = verifySuregiftsWebhookSignature(ORDER_BODY, sign(ORDER_BODY, "whsec_wrong"));
    expect(v.valid).toBe(false);
  });

  it("rejects a tampered body", () => {
    // The whole point: the code cannot be swapped for one the attacker holds.
    const tampered = ORDER_BODY.replace("729936755277", "111111111111");
    const v = verifySuregiftsWebhookSignature(tampered, sign(ORDER_BODY));
    expect(v.valid).toBe(false);
  });

  it("refuses when no secret is configured, rather than waving the request through", () => {
    /*
     * The dangerous default. An unset secret must not mean "verification disabled" — that turns a
     * missing env var into an open endpoint that mints voucher records.
     */
    delete process.env.SUREGIFTS_WEBHOOK_SECRET;
    const v = verifySuregiftsWebhookSignature(ORDER_BODY, sign(ORDER_BODY));
    expect(v.valid).toBe(false);
    expect(v.reason).toMatch(/SUREGIFTS_WEBHOOK_SECRET/);
  });

  it("refuses when the raw body was not captured", () => {
    const v = verifySuregiftsWebhookSignature(undefined, sign(ORDER_BODY));
    expect(v.valid).toBe(false);
    expect(v.reason).toMatch(/raw request body/i);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["whitespace", "   "],
  ])("refuses a %s signature header", (_label, header) => {
    const v = verifySuregiftsWebhookSignature(ORDER_BODY, header as any);
    expect(v.valid).toBe(false);
  });

  it("refuses a duplicated signature header instead of picking one", () => {
    /*
     * Two headers is not a situation with a right answer. Taking the first is how a smuggled header
     * gets honoured ahead of the real one.
     */
    const v = verifySuregiftsWebhookSignature(ORDER_BODY, [sign(ORDER_BODY), "deadbeef"]);
    expect(v.valid).toBe(false);
    expect(v.reason).toMatch(/multiple/i);
  });

  it("does not throw on a short signature — it returns false", () => {
    /*
     * `crypto.timingSafeEqual` throws on a length mismatch. Unhandled, that becomes a 500, and the
     * provider retries a 500 five times with backoff — so a crash here is also a self-inflicted
     * repeated delivery of an attacker's payload.
     */
    expect(() => verifySuregiftsWebhookSignature(ORDER_BODY, "abc")).not.toThrow();
    expect(verifySuregiftsWebhookSignature(ORDER_BODY, "abc").valid).toBe(false);
  });

  it("uses SHA-512, not SHA-256", () => {
    // A 256-bit digest is 64 hex characters; theirs is 128. Wrong algorithm, silently wrong result.
    expect(sign(ORDER_BODY)).toHaveLength(128);
    const sha256 = crypto.createHmac("sha256", SECRET).update(ORDER_BODY).digest("hex");
    expect(verifySuregiftsWebhookSignature(ORDER_BODY, sha256).valid).toBe(false);
  });

  it("names the header the provider actually sends", () => {
    expect(SUREGIFTS_SIGNATURE_HEADER).toBe("signature");
  });
});

describe("parsing", () => {
  it("reads an ORDER_UPDATED download order", () => {
    const e = parseSuregiftsWebhook(ORDER_BODY);
    expect(e?.type).toBe("ORDER_UPDATED");
    if (e?.type !== "ORDER_UPDATED") throw new Error("wrong type");
    expect(e.reference).toBe("VCH-41-A1B2C3");
    expect(e.status).toBe("COMPLETED");
    expect(e.vouchers).toHaveLength(1);
    expect(e.vouchers[0].code).toBe("729936755277");
    expect(e.vouchers[0].serial).toBe(100001);
  });

  it("reads a terminal order that carries no vouchers at all", () => {
    /*
     * CANCELED and FAILED omit the array entirely. An implementation that assumes it is present is
     * one that throws on precisely the events that should trigger a refund.
     */
    const body = `{"type":"ORDER_UPDATED","data":{"orderNumber":"169764","reference":"VCH-9-ZZZZZZ","status":"CANCELED"}}`;
    const e = parseSuregiftsWebhook(body);
    if (e?.type !== "ORDER_UPDATED") throw new Error("wrong type");
    expect(e.status).toBe("CANCELED");
    expect(e.vouchers).toEqual([]);
  });

  it("reads a VOUCHER_UPDATED balance change", () => {
    const body = `{"type":"VOUCHER_UPDATED","data":{"orderNumber":"169761","voucherCode":"SURE-****-****-ABCD","serialNumber":100001,"balance":450.00,"email":"c@example.com"}}`;
    const e = parseSuregiftsWebhook(body);
    if (e?.type !== "VOUCHER_UPDATED") throw new Error("wrong type");
    expect(e.balance).toBe(450);
    expect(e.serialNumber).toBe(100001);
  });

  it("returns null for an unknown event type instead of throwing", () => {
    /*
     * A future event we do not handle must be answerable with 200. Throwing would make it a 500, and
     * a 500 is retried five times for something we were always going to ignore.
     */
    expect(parseSuregiftsWebhook(`{"type":"SOMETHING_NEW","data":{}}`)).toBeNull();
  });

  it("returns null for unparseable or empty bodies", () => {
    expect(parseSuregiftsWebhook("not json")).toBeNull();
    expect(parseSuregiftsWebhook("")).toBeNull();
    expect(parseSuregiftsWebhook("null")).toBeNull();
  });

  it("normalises the status word so casing cannot change behaviour", () => {
    const body = `{"type":"ORDER_UPDATED","data":{"reference":"VCH-1-AAAAAA","status":" completed "}}`;
    const e = parseSuregiftsWebhook(body);
    if (e?.type !== "ORDER_UPDATED") throw new Error("wrong type");
    expect(e.status).toBe("COMPLETED");
  });

  it("does not treat PROCESSING as terminal", () => {
    // The event only fires on a terminal state, so PROCESSING arriving means their behaviour changed
    // and it should surface as unrecognised rather than be quietly accepted as an outcome.
    expect(WEBHOOK_TERMINAL_STATUSES).not.toContain("PROCESSING" as never);
    expect([...WEBHOOK_TERMINAL_STATUSES].sort()).toEqual([
      "CANCELED",
      "COMPLETED",
      "FAILED",
      "PARTIALLY_COMPLETED",
    ]);
  });
});

describe("idempotency", () => {
  it("gives the same key for a redelivered event", () => {
    /*
     * They retry up to five times and treat a timeout as failure, so a duplicate WILL arrive —
     * including after we processed it but answered too slowly. Without a stable key, a duplicate
     * re-runs the handler: a second notification, or a second refund.
     */
    const a = parseSuregiftsWebhook(ORDER_BODY)!;
    const b = parseSuregiftsWebhook(ORDER_BODY)!;
    expect(suregiftsWebhookIdempotencyKey(a)).toBe(suregiftsWebhookIdempotencyKey(b));
  });

  it("gives different keys for different statuses of the same order", () => {
    // PROCESSING→COMPLETED and COMPLETED→CANCELED are distinct events about one order, and collapsing
    // them would drop the second.
    const completed = parseSuregiftsWebhook(ORDER_BODY)!;
    const failed = parseSuregiftsWebhook(
      `{"type":"ORDER_UPDATED","data":{"orderNumber":"169761","reference":"VCH-41-A1B2C3","status":"FAILED"}}`,
    )!;
    expect(suregiftsWebhookIdempotencyKey(completed)).not.toBe(
      suregiftsWebhookIdempotencyKey(failed),
    );
  });

  it("does not put a voucher code in the key", () => {
    /*
     * The key gets logged, cached and very likely indexed. A bearer code inside it would be a leak in
     * every one of those places at once.
     */
    const e = parseSuregiftsWebhook(ORDER_BODY)!;
    const key = suregiftsWebhookIdempotencyKey(e);
    expect(key).not.toContain("729936755277");
    expect(key).not.toContain("4821");
  });
});
