import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  constantTimeEquals,
  deriveSwervEventKey,
  redactSwervPayload,
  verifyContactlessSignature,
  verifySharedSecret,
  verifySwervWebhook,
} from "../webhookEvents.js";
import type { SwervWebhookEnvelope } from "../types.js";

const SECRET = "whsec_swerv_shared_secret_value";
const SIGNING_KEY = "whsign_swerv_signing_key_value";

function derive(
  envelope: SwervWebhookEnvelope,
  headers: Record<string, unknown> = {},
  rawBody?: string,
) {
  return deriveSwervEventKey({
    envelope,
    headers,
    rawBody: rawBody ?? JSON.stringify(envelope),
  });
}

describe("shared-secret authentication", () => {
  it("accepts a matching X-SWERV-SECRET", () => {
    expect(verifySharedSecret({ "x-swerv-secret": SECRET }, SECRET)).toEqual({
      ok: true,
      scheme: "shared_secret",
    });
  });

  it("rejects a mismatched secret", () => {
    const result = verifySharedSecret({ "x-swerv-secret": "wrong" }, SECRET);
    expect(result.ok).toBe(false);
  });

  it("rejects a missing header", () => {
    const result = verifySharedSecret({}, SECRET);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.reason).toContain("missing");
  });

  it("fails closed when no secret is configured", () => {
    const result = verifySharedSecret({ "x-swerv-secret": "anything" }, "");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("not configured");
  });

  it("finds the header whatever its casing", () => {
    expect(verifySharedSecret({ "X-SWERV-SECRET": SECRET }, SECRET).ok).toBe(true);
    expect(verifySharedSecret({ "X-Swerv-Secret": SECRET }, SECRET).ok).toBe(true);
  });

  it("handles a header delivered as an array", () => {
    expect(verifySharedSecret({ "x-swerv-secret": [SECRET] }, SECRET).ok).toBe(true);
  });
});

describe("constantTimeEquals", () => {
  it("compares equal and unequal values correctly", () => {
    expect(constantTimeEquals("abc", "abc")).toBe(true);
    expect(constantTimeEquals("abc", "abd")).toBe(false);
  });

  it("does not throw on differing lengths", () => {
    expect(constantTimeEquals("short", "a much longer value")).toBe(false);
    expect(constantTimeEquals("", "x")).toBe(false);
  });

  it("actually compares in constant time, which only the source can show", () => {
    const source = readFileSync(new URL("../webhookEvents.ts", import.meta.url), "utf8");
    const body = source.slice(
      source.indexOf("export function constantTimeEquals"),
      source.indexOf("export type SwervWebhookAuthResult"),
    );
    expect(body).toContain("timingSafeEqual(");
    expect(body).toContain("createHash(\"sha256\")");
    expect(body).not.toMatch(/return\s+a\s*===\s*b/);
  });
});

describe("HMAC authentication for the confidential event", () => {
  const body = JSON.stringify({
    event: "card.contactless.activation",
    id: "3ca42ad1-1eb9-4ee7-828b-e00fbd2234c0",
    data: { customer_id: "cus_1", email: "a@b.co", activation_code: "328893" },
  });

  function signedHeaders(timestamp: number, rawBody = body, key = SIGNING_KEY) {
    const digest = createHmac("sha256", key).update(`${timestamp}.${rawBody}`).digest("hex");
    return {
      "x-swerv-event": "card.contactless.activation",
      "x-swerv-timestamp": String(timestamp),
      "x-swerv-signature": `t=${timestamp},v1=${digest}`,
    };
  }

  it("accepts a correctly signed delivery", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = verifyContactlessSignature(body, signedHeaders(now), SIGNING_KEY, now);
    expect(result).toEqual({ ok: true, scheme: "hmac" });
  });

  it("signs over `<timestamp>.<rawBody>` exactly as documented", () => {
    const now = 1_700_000_000;
    const digest = createHmac("sha256", SIGNING_KEY).update(`${now}.${body}`).digest("hex");
    const result = verifyContactlessSignature(
      body,
      {
        "x-swerv-timestamp": String(now),
        "x-swerv-signature": `t=${now},v1=${digest}`,
      },
      SIGNING_KEY,
      now,
    );
    expect(result.ok).toBe(true);
  });

  it("rejects a signature made with a different key", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = verifyContactlessSignature(
      body,
      signedHeaders(now, body, "the-wrong-key"),
      SIGNING_KEY,
      now,
    );
    expect(result.ok).toBe(false);
  });

  it("rejects a body that has been altered after signing", () => {
    const now = Math.floor(Date.now() / 1000);
    const headers = signedHeaders(now, body);
    const tampered = body.replace("328893", "000000");
    const result = verifyContactlessSignature(tampered, headers, SIGNING_KEY, now);
    expect(result.ok).toBe(false);
  });

  it("rejects a stale timestamp, so a captured body cannot be replayed forever", () => {
    const then = Math.floor(Date.now() / 1000) - 3600;
    const result = verifyContactlessSignature(
      body,
      signedHeaders(then),
      SIGNING_KEY,
      Math.floor(Date.now() / 1000),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("tolerance");
  });

  it("rejects a timestamp too far in the future", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = verifyContactlessSignature(body, signedHeaders(now + 3600), SIGNING_KEY, now);
    expect(result.ok).toBe(false);
  });

  it("refuses when the raw body is unavailable instead of verifying an empty one", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = verifyContactlessSignature(undefined, signedHeaders(now), SIGNING_KEY, now);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("raw request body");
  });

  it("fails closed with no signing key configured", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = verifyContactlessSignature(body, signedHeaders(now), "", now);
    expect(result.ok).toBe(false);
  });

  it("rejects a non-numeric timestamp", () => {
    const result = verifyContactlessSignature(
      body,
      { "x-swerv-timestamp": "not-a-number", "x-swerv-signature": "t=x,v1=y" },
      SIGNING_KEY,
    );
    expect(result.ok).toBe(false);
  });

  it("accepts a Buffer raw body as well as a string", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = verifyContactlessSignature(
      Buffer.from(body, "utf8"),
      signedHeaders(now),
      SIGNING_KEY,
      now,
    );
    expect(result.ok).toBe(true);
  });
});

describe("scheme selection", () => {
  it("requires HMAC for the contactless event even if a shared secret is present", () => {
    const result = verifySwervWebhook({
      headers: { "x-swerv-secret": SECRET },
      rawBody: "{}",
      eventName: "card.contactless.activation",
      sharedSecret: SECRET,
      signingKey: SIGNING_KEY,
    });
    expect(result.ok).toBe(false);
  });

  it("uses the shared secret for ordinary events", () => {
    const result = verifySwervWebhook({
      headers: { "x-swerv-secret": SECRET },
      rawBody: "{}",
      eventName: "card.created",
      sharedSecret: SECRET,
      signingKey: SIGNING_KEY,
    });
    expect(result).toEqual({ ok: true, scheme: "shared_secret" });
  });

  it("still requires the signature when the header names an ordinary event but the body is contactless", () => {
    const result = verifySwervWebhook({
      headers: {
        "x-swerv-event": "card.updated",
        "x-swerv-secret": SECRET,
      },
      rawBody: "{}",
      eventName: "card.contactless.activation",
      sharedSecret: SECRET,
      signingKey: SIGNING_KEY,
    });
    expect(result.ok).toBe(false);
  });

  it("prefers the X-SWERV-Event header over the body's claim", () => {
    const result = verifySwervWebhook({
      headers: {
        "x-swerv-event": "card.contactless.activation",
        "x-swerv-secret": SECRET,
      },
      rawBody: "{}",
      eventName: "card.created",
      sharedSecret: SECRET,
      signingKey: SIGNING_KEY,
    });
    expect(result.ok).toBe(false);
  });
});

describe("event key derivation", () => {
  it("prefers a real provider event id when Swerv sends one", () => {
    const identity = derive(
      { event: "card.created", data: { id: "card_1" } },
      { "x-swerv-event-id": "evt_stable_123" },
    );
    expect(identity.source).toBe("provider_event_id");
  });

  it("uses the envelope id for the contactless event", () => {
    const identity = derive({
      event: "card.contactless.activation",
      id: "3ca42ad1-1eb9-4ee7-828b-e00fbd2234c0",
      data: {},
    });
    expect(identity.source).toBe("envelope_id");
  });

  it("uses body or provider-delivery identity when funding has no transaction id", () => {
    const envelope: SwervWebhookEnvelope = {
      event: "card.transaction",
      data: {
        card_id: "card_1",
        reference: "ref_1",
        status: "APPROVED",
        amount: 1000,
        category: "FUNDING",
      },
    };
    expect(derive(envelope).source).toBe("body_hash");
    expect(derive(envelope, { "x-swerv-event-id": "evt_funding_1" }).source).toBe(
      "provider_event_id",
    );
  });

  it("falls back to a body hash when the payload carries no identity", () => {
    const identity = derive({ event: "card.created", data: {} });
    expect(identity.source).toBe("body_hash");
  });

  it("namespaces keys so they cannot collide with another issuer's keys already stored", () => {
    const identity = derive({ event: "card.created", data: { id: "card_1", updated_at: "t" } });
    expect(identity.eventKey.startsWith("swerv:card.created:")).toBe(true);
  });

  it("carries no payload content in the key itself", () => {
    const identity = derive({
      event: "card.transaction",
      data: { card_id: "card_secret_id", reference: "ref_secret", status: "APPROVED" },
    });
    expect(identity.eventKey).not.toContain("ref_secret");
    expect(identity.eventKey).not.toContain("card_secret_id");
  });

  it("extracts the card id for the stored row", () => {
    expect(derive({ event: "card.transaction", data: { card_id: "card_9" } }).cardId).toBe("card_9");
    expect(derive({ event: "card.created", data: { id: "card_9" } }).cardId).toBe("card_9");
  });
});

describe("what must and must not collide", () => {
  it("gives a semantically identical redelivery the same key, so a replay is caught", () => {
    const first: SwervWebhookEnvelope = {
      event: "card.transaction",
      data: { card_id: "card_1", reference: "ref_1", status: "APPROVED", amount: 1000 },
    };
    const reordered: SwervWebhookEnvelope = {
      data: { amount: 1000, status: "APPROVED", reference: "ref_1", card_id: "card_1" },
      event: "card.transaction",
    };
    expect(derive(first).eventKey).toBe(derive(reordered).eventKey);
  });

  it("gives APPROVED and REVERSE for one reference DIFFERENT keys", () => {
    const approved = derive({
      event: "card.transaction",
      data: { card_id: "card_1", reference: "ref_1", status: "APPROVED", amount: 1000 },
    });
    const reversed = derive({
      event: "card.transaction",
      data: { card_id: "card_1", reference: "ref_1", status: "REVERSE", amount: 1000 },
    });
    expect(approved.eventKey).not.toBe(reversed.eventKey);
  });

  it("distinguishes DECLINED from APPROVED for the same reference", () => {
    const a = derive({
      event: "card.transaction",
      data: { card_id: "c", reference: "r", status: "APPROVED" },
    });
    const b = derive({
      event: "card.transaction",
      data: { card_id: "c", reference: "r", status: "DECLINED" },
    });
    expect(a.eventKey).not.toBe(b.eventKey);
  });

  it("keys a transaction on transaction_id, not on reference", () => {
    const a = derive({
      event: "card.transaction",
      data: { card_id: "c", transaction_id: "txn_1", reference: "ref_1", status: "COMPLETED" },
    });
    const b = derive({
      event: "card.transaction",
      data: { card_id: "c", transaction_id: "txn_1", reference: "ref_2", status: "COMPLETED" },
    });
    expect(a.eventKey).toBe(b.eventKey);
  });

  it("gives a redelivery the same key even if amount or updated_at were refreshed", () => {
    const first = derive({
      event: "card.transaction",
      data: {
        card_id: "c",
        transaction_id: "txn_1",
        status: "COMPLETED",
        amount: 1000,
        updated_at: "2026-08-31T10:00:00Z",
      },
    });
    const redelivered = derive({
      event: "card.transaction",
      data: {
        card_id: "c",
        transaction_id: "txn_1",
        status: "COMPLETED",
        amount: 950,
        updated_at: "2026-08-31T11:30:00Z",
      },
    });
    expect(first.eventKey).toBe(redelivered.eventKey);
  });

  it("still separates PENDING from COMPLETED for one transaction", () => {
    const pending = derive({
      event: "card.transaction",
      data: { card_id: "c", transaction_id: "txn_1", status: "PENDING" },
    });
    const completed = derive({
      event: "card.transaction",
      data: { card_id: "c", transaction_id: "txn_1", status: "COMPLETED" },
    });
    expect(pending.eventKey).not.toBe(completed.eventKey);
  });

  it("separates two charges of different types on one transaction", () => {
    const decline = derive({
      event: "card.charges",
      data: { card_id: "c", transaction_id: "txn_1", charge_type: "CARD_DECLINE_FEE" },
    });
    const other = derive({
      event: "card.charges",
      data: { card_id: "c", transaction_id: "txn_1", charge_type: "CARD_MAINTENANCE_FEE" },
    });
    expect(decline.eventKey).not.toBe(other.eventKey);
  });

  it("keeps a transaction and a charge sharing one id distinct", () => {
    const txn = derive({
      event: "card.transaction",
      data: { card_id: "c", transaction_id: "txn_1", status: "DECLINED" },
    });
    const charge = derive({
      event: "card.charges",
      data: { card_id: "c", transaction_id: "txn_1", charge_type: "CARD_DECLINE_FEE", status: "DECLINED" },
    });
    expect(txn.eventKey).not.toBe(charge.eventKey);
  });

  it("distinguishes two fundings that differ only by resulting balance", () => {
    const first = derive({
      event: "card.updated",
      data: { id: "card_1", balance: 1000, status: "ACTIVE", updated_at: "2026-08-31T10:00:00Z" },
    });
    const second = derive({
      event: "card.updated",
      data: { id: "card_1", balance: 2000, status: "ACTIVE", updated_at: "2026-08-31T10:00:00Z" },
    });
    expect(first.eventKey).not.toBe(second.eventKey);
  });

  it("distinguishes a freeze from a later unfreeze of the same card", () => {
    const frozen = derive({
      event: "card.freezed",
      data: { id: "card_1", status: "ACTIVE", updated_at: "2026-08-31T10:00:00Z" },
    });
    const unfrozen = derive({
      event: "card.unfreezed",
      data: { id: "card_1", status: "ACTIVE", updated_at: "2026-08-31T10:05:00Z" },
    });
    expect(frozen.eventKey).not.toBe(unfrozen.eventKey);
  });

  it("distinguishes a re-freeze at a later time from the first freeze", () => {
    const first = derive({
      event: "card.freezed",
      data: { id: "card_1", status: "ACTIVE", updated_at: "2026-08-31T10:00:00Z" },
    });
    const again = derive({
      event: "card.freezed",
      data: { id: "card_1", status: "ACTIVE", updated_at: "2026-08-31T12:00:00Z" },
    });
    expect(first.eventKey).not.toBe(again.eventKey);
  });

  it("distinguishes two different charge types on one card", () => {
    const decline = derive({
      event: "card.charges",
      data: { card_id: "c", reference: "r1", charge_type: "CARD_DECLINE_FEE", amount: 50 },
    });
    const crossBorder = derive({
      event: "card.charges",
      data: { card_id: "c", reference: "r2", charge_type: "CROSS_BORDER_FEE", amount: 50 },
    });
    expect(decline.eventKey).not.toBe(crossBorder.eventKey);
  });

  it("distinguishes the same id across different event types", () => {
    const created = derive({ event: "card.created", data: { id: "card_1", updated_at: "t" } });
    const terminated = derive({ event: "card.terminated", data: { id: "card_1", updated_at: "t" } });
    expect(created.eventKey).not.toBe(terminated.eventKey);
  });

  it("gives byte-different bodies different keys under the hash fallback", () => {
    const a = derive({ event: "card.created", data: {} }, {}, '{"event":"card.created","data":{}}');
    const b = derive({ event: "card.created", data: {} }, {}, '{"event":"card.created","data":{ }}');
    expect(a.eventKey).not.toBe(b.eventKey);
  });

  it("handles an unknown future event type without falling straight to a body hash", () => {
    const identity = derive({
      event: "card.something.new",
      data: { id: "x", status: "OK", updated_at: "t" },
    });
    expect(identity.source).toBe("payload_fields");
  });
});

describe("payload redaction before storage", () => {
  it("strips the contactless activation code", () => {
    const redacted = redactSwervPayload({
      event: "card.contactless.activation",
      data: { customer_id: "cus_1", email: "a@b.co", activation_code: "328893" },
    });
    expect(JSON.stringify(redacted)).not.toContain("328893");
    expect(JSON.stringify(redacted)).toContain("[redacted]");
    expect(JSON.stringify(redacted)).toContain("cus_1");
  });

  it("leaves every other event untouched, because the raw event is the audit record", () => {
    const payload = {
      event: "card.transaction",
      data: { card_id: "c", reference: "r", amount: 1000, merchant_name: "Google Inc" },
    };
    expect(redactSwervPayload(payload)).toEqual(payload);
  });

  it("is safe on non-object input", () => {
    expect(redactSwervPayload(null)).toBeNull();
    expect(redactSwervPayload("string")).toBe("string");
  });
});

describe("redaction is keyed on the field, not the event", () => {
  it("strips card credentials from an event type this code does not handle", () => {
    const redacted = redactSwervPayload({
      event: "card.something.new",
      data: { card_id: "c", card_number: "5412750112345678", cvv: "123" },
    });
    const text = JSON.stringify(redacted);
    expect(text).not.toContain("5412750112345678");
    expect(text).not.toContain('"123"');
    expect(text).toContain("[redacted]");
  });

  it.each(["card_number", "cardNumber", "pan", "cvv", "cvv2", "encrypted_details", "activation_code", "secret", "access_token"])(
    "redacts %o wherever it appears",
    (key) => {
      const redacted = redactSwervPayload({ event: "card.updated", data: { [key]: "SENSITIVE" } });
      expect(JSON.stringify(redacted)).not.toContain("SENSITIVE");
    },
  );

  it("redacts case-insensitively", () => {
    const redacted = redactSwervPayload({ event: "x", data: { CVV: "999", Card_Number: "5412750112345678" } });
    const text = JSON.stringify(redacted);
    expect(text).not.toContain("999");
    expect(text).not.toContain("5412750112345678");
  });

  it("redacts nested structures", () => {
    const redacted = redactSwervPayload({
      event: "x",
      data: { card: { details: { cvv: "123" } }, list: [{ pan: "5412750112345678" }] },
    });
    const text = JSON.stringify(redacted);
    expect(text).not.toContain("123");
    expect(text).not.toContain("5412750112345678");
  });

  it("preserves that the field was present, which is audit-relevant", () => {
    const redacted = redactSwervPayload({ event: "x", data: { cvv: "123" } }) as {
      data: Record<string, unknown>;
    };
    expect(redacted.data).toHaveProperty("cvv", "[redacted]");
  });

  it("leaves non-sensitive fields fully intact for reconciliation", () => {
    const redacted = redactSwervPayload({
      event: "card.transaction",
      data: { card_id: "c", reference: "ref_1", amount: 1000, merchant_name: "Google Inc", status: "APPROVED" },
    });
    const text = JSON.stringify(redacted);
    expect(text).toContain("ref_1");
    expect(text).toContain("Google Inc");
    expect(text).toContain("APPROVED");
    expect(text).toContain("1000");
  });

  it("does not recurse without bound on a deeply nested payload", () => {
    let deep: Record<string, unknown> = { cvv: "123" };
    for (let i = 0; i < 50; i += 1) deep = { nested: deep };
    expect(() => redactSwervPayload({ event: "x", data: deep })).not.toThrow();
  });

  it("preserves null and undefined rather than stringifying them", () => {
    const redacted = redactSwervPayload({ event: "x", data: { cvv: null } }) as {
      data: Record<string, unknown>;
    };
    expect(redacted.data.cvv).toBeNull();
  });
});

describe("idempotency key for the money-bearing events", () => {
  const txn = (over: Record<string, unknown> = {}) => ({
    event: "card.transaction",
    data: { transaction_id: "txn_1", status: "COMPLETED", card_id: "card_1", ...over },
  });

  const keyFor = (envelope: any, headers: Record<string, unknown> = {}) =>
    deriveSwervEventKey({ envelope, headers, rawBody: JSON.stringify(envelope) });

  it("ignores X-SWERV-Event-Id for card.transaction", () => {
    const withHeader = keyFor(txn(), { "x-swerv-event-id": "evt_abc" });
    const without = keyFor(txn());

    expect(withHeader.source).toBe("payload_fields");
    expect(withHeader.eventKey).toBe(without.eventKey);
  });

  it("ignores a top-level envelope id for card.transaction", () => {
    const withId = keyFor({ ...txn(), id: "txn_1" });
    expect(withId.source).toBe("payload_fields");
    expect(withId.eventKey).toBe(keyFor(txn()).eventKey);
  });

  it("PENDING and COMPLETED for one transaction are DIFFERENT events", () => {
    const pending = keyFor(txn({ status: "PENDING" }));
    const completed = keyFor(txn({ status: "COMPLETED" }));
    expect(pending.eventKey).not.toBe(completed.eventKey);
  });

  it("a redelivery of the SAME state change is the same key", () => {
    const first = keyFor(txn(), { "x-swerv-event-id": "delivery_1" });
    const second = keyFor(txn(), { "x-swerv-event-id": "delivery_2" });
    expect(first.eventKey).toBe(second.eventKey);
  });

  it("two different transactions never collide", () => {
    expect(keyFor(txn({ transaction_id: "txn_1" })).eventKey).not.toBe(
      keyFor(txn({ transaction_id: "txn_2" })).eventKey,
    );
  });

  it("card.charges keys on the charge type too, since one txn can attract several", () => {
    const decline = keyFor({
      event: "card.charges",
      data: { reference: "fee_1", charge_type: "CARD_DECLINE_FEE", status: "COMPLETED" },
    });
    const other = keyFor({
      event: "card.charges",
      data: { reference: "fee_1", charge_type: "CARD_MAINTENANCE_FEE", status: "COMPLETED" },
    });
    expect(decline.source).toBe("payload_fields");
    expect(decline.eventKey).not.toBe(other.eventKey);
  });

  it("falls back to the body hash, never to an id of unknown stability", () => {
    const k = keyFor({ event: "card.transaction", id: "txn_1", data: { card_id: "card_1" } });
    expect(k.source).toBe("body_hash");
  });

  it("the non-money events still prefer a provider event id", () => {
    const k = keyFor(
      { event: "card.freezed", data: { id: "card_1", status: "FREEZE" } },
      { "x-swerv-event-id": "evt_freeze_1" },
    );
    expect(k.source).toBe("provider_event_id");
  });
});
