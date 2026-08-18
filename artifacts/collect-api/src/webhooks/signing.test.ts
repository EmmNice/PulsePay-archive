/**
 * Webhook signing tests.
 *
 * We are the signer here, so the thing to prove is that a merchant following our
 * documented verification recipe accepts what we send and rejects everything else — a
 * tampered body, a wrong secret, and, most importantly, a replay.
 */
import { describe, expect, it } from "vitest";
import { signWebhook, verifyWebhookSignature } from "./signing.js";

const SECRET = "whsec_0123456789abcdef";
const BODY = JSON.stringify({ id: "evt_1", type: "payment.succeeded", data: { amount: 500000 } });
const NOW = 1_760_000_000;

function sign(overrides: { secret?: string; body?: string; timestampSeconds?: number } = {}) {
  return signWebhook({
    secret: overrides.secret ?? SECRET,
    body: overrides.body ?? BODY,
    eventId: "evt_1",
    eventType: "payment.succeeded",
    timestampSeconds: overrides.timestampSeconds ?? NOW,
  });
}

describe("a merchant verifying our signature", () => {
  it("accepts a delivery signed with their secret", () => {
    const signed = sign();
    const result = verifyWebhookSignature({
      secret: SECRET,
      body: signed.body,
      signatureHeader: signed.headers["x-pulsepay-signature"]!,
      nowSeconds: NOW,
    });
    expect(result.valid).toBe(true);
  });

  it("rejects a tampered body", () => {
    /*
     * The signature covers the exact bytes. A body altered in flight — an amount bumped,
     * a reference swapped — no longer matches, which is the entire point of signing.
     */
    const signed = sign();
    const result = verifyWebhookSignature({
      secret: SECRET,
      body: signed.body.replace("500000", "999999"),
      signatureHeader: signed.headers["x-pulsepay-signature"]!,
      nowSeconds: NOW,
    });
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("mismatch");
  });

  it("rejects a signature made with a different secret", () => {
    const signed = sign({ secret: "whsec_someone_elses_secret" });
    const result = verifyWebhookSignature({
      secret: SECRET,
      body: signed.body,
      signatureHeader: signed.headers["x-pulsepay-signature"]!,
      nowSeconds: NOW,
    });
    expect(result.valid).toBe(false);
  });

  it("rejects a replayed delivery once it is stale", () => {
    /*
     * THE REASON THE TIMESTAMP IS UNDER THE SIGNATURE.
     *
     * A captured delivery replayed an hour later has a perfectly valid HMAC — it is our
     * real signature. What makes it a replay is the age, so verification rejects it on the
     * timestamp before the HMAC even matters. Without the timestamp in the signed payload
     * an attacker could refresh it and replay forever.
     */
    const signed = sign({ timestampSeconds: NOW - 3600 });
    const result = verifyWebhookSignature({
      secret: SECRET,
      body: signed.body,
      signatureHeader: signed.headers["x-pulsepay-signature"]!,
      nowSeconds: NOW,
      toleranceSeconds: 300,
    });
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("stale");
  });

  it("accepts a delivery within the freshness window", () => {
    const signed = sign({ timestampSeconds: NOW - 100 });
    const result = verifyWebhookSignature({
      secret: SECRET,
      body: signed.body,
      signatureHeader: signed.headers["x-pulsepay-signature"]!,
      nowSeconds: NOW,
      toleranceSeconds: 300,
    });
    expect(result.valid).toBe(true);
  });

  it("rejects a malformed signature header without throwing", () => {
    for (const header of ["", "garbage", "v1", "t=,s=", "s=abc"]) {
      const result = verifyWebhookSignature({
        secret: SECRET,
        body: BODY,
        signatureHeader: header,
        nowSeconds: NOW,
      });
      expect(result.valid, header).toBe(false);
    }
  });
});

describe("the signed delivery", () => {
  it("carries the event id and type in headers for routing and dedupe", () => {
    const signed = sign();
    expect(signed.headers["x-pulsepay-event-id"]).toBe("evt_1");
    expect(signed.headers["x-pulsepay-event-type"]).toBe("payment.succeeded");
    expect(signed.headers["x-pulsepay-timestamp"]).toBe(String(NOW));
  });

  it("names the scheme version, so a v2 can coexist during rotation", () => {
    expect(sign().headers["x-pulsepay-signature"]).toMatch(/^v1,/);
  });

  it("signs the exact body it returns to send", () => {
    // Signing and sending must use the same string; the function returns both so a caller
    // cannot sign one thing and send another.
    const signed = sign();
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        body: signed.body,
        signatureHeader: signed.headers["x-pulsepay-signature"]!,
        nowSeconds: NOW,
      }).valid,
    ).toBe(true);
  });
});
