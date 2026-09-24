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

function sign(body: string, secret = SECRET): string {
  return crypto.createHmac("sha512", Buffer.from(secret, "utf8")).update(Buffer.from(body, "utf8")).digest("hex");
}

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
    const v = verifySuregiftsWebhookSignature(ORDER_BODY, sign(ORDER_BODY).toUpperCase());
    expect(v.valid).toBe(true);
  });

  it("rejects a body that has been parsed and re-stringified", () => {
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
    const tampered = ORDER_BODY.replace("729936755277", "111111111111");
    const v = verifySuregiftsWebhookSignature(tampered, sign(ORDER_BODY));
    expect(v.valid).toBe(false);
  });

  it("refuses when no secret is configured, rather than waving the request through", () => {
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
    const v = verifySuregiftsWebhookSignature(ORDER_BODY, [sign(ORDER_BODY), "deadbeef"]);
    expect(v.valid).toBe(false);
    expect(v.reason).toMatch(/multiple/i);
  });

  it("does not throw on a short signature — it returns false", () => {
    expect(() => verifySuregiftsWebhookSignature(ORDER_BODY, "abc")).not.toThrow();
    expect(verifySuregiftsWebhookSignature(ORDER_BODY, "abc").valid).toBe(false);
  });

  it("uses SHA-512, not SHA-256", () => {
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
    const a = parseSuregiftsWebhook(ORDER_BODY)!;
    const b = parseSuregiftsWebhook(ORDER_BODY)!;
    expect(suregiftsWebhookIdempotencyKey(a)).toBe(suregiftsWebhookIdempotencyKey(b));
  });

  it("gives different keys for different statuses of the same order", () => {
    const completed = parseSuregiftsWebhook(ORDER_BODY)!;
    const failed = parseSuregiftsWebhook(
      `{"type":"ORDER_UPDATED","data":{"orderNumber":"169761","reference":"VCH-41-A1B2C3","status":"FAILED"}}`,
    )!;
    expect(suregiftsWebhookIdempotencyKey(completed)).not.toBe(
      suregiftsWebhookIdempotencyKey(failed),
    );
  });

  it("does not put a voucher code in the key", () => {
    const e = parseSuregiftsWebhook(ORDER_BODY)!;
    const key = suregiftsWebhookIdempotencyKey(e);
    expect(key).not.toContain("729936755277");
    expect(key).not.toContain("4821");
  });
});
