/**
 * Swerv webhook authentication and event identity.
 *
 * Two things are pinned here.
 *
 * **Authentication fails closed.** An unauthenticatable webhook endpoint that
 * accepts anyway is an unauthenticated write path into the card system, so a
 * missing secret must mean reject, never allow.
 *
 * **Deduplication is possible at all.** Standard Swerv events carry no event id and
 * no signature — only a static shared-secret header, which is replayable by
 * construction. The derived key is therefore the only thing standing between a
 * replayed delivery and a duplicated effect, and the most important case is that a
 * genuine `APPROVED` → `REVERSE` pair for one reference does NOT collide, because
 * suppressing a reversal is the worst outcome available: money moves and the ledger
 * never hears about it.
 */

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

// ── Shared-secret authentication ─────────────────────────────────────────────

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
    // The dangerous direction: "not configured" must never mean "allow".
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
    // timingSafeEqual throws on a length mismatch, which would be both a crash
    // and a timing signal; hashing first makes the comparison well-formed.
    expect(constantTimeEquals("short", "a much longer value")).toBe(false);
    expect(constantTimeEquals("", "x")).toBe(false);
  });

  it("actually compares in constant time, which only the source can show", () => {
    /*
     * A source assertion, and deliberately so — this is the one property in this file that no
     * behavioural test can reach.
     *
     * A mutation test proved it: replacing the whole body with `return a === b` left every
     * other test in this suite and all 73 webhook tests green, because `===` gives identical
     * answers. The difference is purely the timing side-channel, and `expect` cannot observe
     * how long a comparison took reliably enough to assert on.
     *
     * Swerv authenticate standard financial webhooks with a static shared secret, so this
     * function is the only thing standing between an attacker and recovering that secret one
     * byte at a time from response timings. That makes "how" it compares part of the contract,
     * not an implementation detail.
     */
    const source = readFileSync(new URL("../webhookEvents.ts", import.meta.url), "utf8");
    const body = source.slice(
      source.indexOf("export function constantTimeEquals"),
      source.indexOf("export type SwervWebhookAuthResult"),
    );
    expect(body).toContain("timingSafeEqual(");
    // Hashed first, so a length mismatch cannot throw and cannot leak the length either.
    expect(body).toContain("createHash(\"sha256\")");
    // And it must not have quietly become an ordinary comparison.
    expect(body).not.toMatch(/return\s+a\s*===\s*b/);
  });
});

// ── HMAC authentication (card.contactless.activation) ────────────────────────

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
    // Pins the message construction. Getting this wrong means never accepting a
    // real delivery, which would look like a provider outage.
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
    // `createHmac().update(undefined)` throws, and a verifier that treated "no
    // body" as "nothing to check" would fail OPEN.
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
    // Claiming to be the confidential event makes verification stricter, never
    // looser — so reading the name from the body is safe.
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

// ── Event identity / idempotency ─────────────────────────────────────────────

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
    // The single most important assertion in this file. Keying on reference alone
    // would silently discard the reversal.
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

  /*
   * Swerv specified the key on 2026-08-31: `event + transaction_id + status`.
   *
   * The two assertions below are about the DIRECTION of the error. A key built from more
   * fields than that is more unique, so a redelivery that differs in any of them derives a
   * new key, misses the duplicate check and is processed twice. For an event that credits
   * a customer's wallet, under-deduplicating is the dangerous direction.
   */
  it("keys a transaction on transaction_id, not on reference", () => {
    const a = derive({
      event: "card.transaction",
      data: { card_id: "c", transaction_id: "txn_1", reference: "ref_1", status: "COMPLETED" },
    });
    const b = derive({
      event: "card.transaction",
      data: { card_id: "c", transaction_id: "txn_1", reference: "ref_2", status: "COMPLETED" },
    });
    // Same transaction, different reference — one event.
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
    // Both are the same state change. An earlier version keyed on amount and updated_at
    // too, so this pair derived two keys and the withdrawal would have been confirmed —
    // and the customer credited — twice.
    expect(first.eventKey).toBe(redelivered.eventKey);
  });

  it("still separates PENDING from COMPLETED for one transaction", () => {
    // A withdrawal legitimately reports twice as it settles. Both must be processed.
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
    // card.updated fires on funding; updated_at has second granularity and can
    // collide, so balance is part of the identity.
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
    // It is a bearer credential for provisioning the card into a wallet, and
    // Swerv keeps it out of their own webhook logs.
    const redacted = redactSwervPayload({
      event: "card.contactless.activation",
      data: { customer_id: "cus_1", email: "a@b.co", activation_code: "328893" },
    });
    expect(JSON.stringify(redacted)).not.toContain("328893");
    expect(JSON.stringify(redacted)).toContain("[redacted]");
    // Non-secret context is preserved so the event stays useful for audit.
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
    // raw_payload is stored for EVERY authenticated delivery, including unknown
    // event types. Redacting only card.contactless.activation depended on Swerv
    // never putting card details in another event.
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


/**
 * ── The money-bearing events must use the key Swerv specified ──────────────────
 *
 * Swerv's instruction, restated twice now: "use `event + transaction_id + status` as your
 * idempotency key."
 *
 * `deriveSwervEventKey` used to prefer `X-SWERV-Event-Id`, then `envelope.id`, and only fall
 * back to that composite. Both of those preferences carry a risk that cannot be ruled out
 * without knowing their uniqueness guarantee, and the composite is the one the provider has
 * told us is correct:
 *
 *   · If `X-SWERV-Event-Id` were unique per DELIVERY rather than per state change, a
 *     redelivery of one event would derive a NEW key, miss the duplicate check, and be
 *     processed twice. On a WITHDRAW settlement that is a double credit to a customer.
 *   · If `envelope.id` were the TRANSACTION id — stable as the transaction advances PENDING →
 *     COMPLETED — then the settlement would collide with the earlier pending event and be
 *     discarded as a duplicate. Money moves and the ledger never hears about it.
 *
 * Two of three possibilities are harmful, one is neutral, and the provider has stated the
 * answer. So for `card.transaction` and `card.charges` the composite wins outright.
 */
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
    // Same state change ⇒ same key, whether or not the header is present.
    expect(withHeader.eventKey).toBe(without.eventKey);
  });

  it("ignores a top-level envelope id for card.transaction", () => {
    const withId = keyFor({ ...txn(), id: "txn_1" });
    expect(withId.source).toBe("payload_fields");
    expect(withId.eventKey).toBe(keyFor(txn()).eventKey);
  });

  it("PENDING and COMPLETED for one transaction are DIFFERENT events", () => {
    /*
     * The failure this ordering prevents. If these collided, the settlement would be dropped
     * as a duplicate of the pending notification and the withdrawal would never confirm.
     */
    const pending = keyFor(txn({ status: "PENDING" }));
    const completed = keyFor(txn({ status: "COMPLETED" }));
    expect(pending.eventKey).not.toBe(completed.eventKey);
  });

  it("a redelivery of the SAME state change is the same key", () => {
    // The other half: over-deduplicating is the safe direction, and it must still work.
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
    // A card.transaction with no usable identifier must not silently borrow envelope.id.
    const k = keyFor({ event: "card.transaction", id: "txn_1", data: { card_id: "card_1" } });
    expect(k.source).toBe("body_hash");
  });

  it("the non-money events still prefer a provider event id", () => {
    /*
     * Scoped deliberately. Nothing in the card-state family credits a customer, and a real
     * per-event id is a better dedupe key than a field composite where one exists.
     */
    const k = keyFor(
      { event: "card.freezed", data: { id: "card_1", status: "FREEZE" } },
      { "x-swerv-event-id": "evt_freeze_1" },
    );
    expect(k.source).toBe("provider_event_id");
  });
});
