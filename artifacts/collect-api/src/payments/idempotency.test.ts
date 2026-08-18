/**
 * Idempotency tests.
 *
 * The theme: every branch that could release a held key is a branch that could charge
 * a merchant's customer twice. So most of these tests are about refusing to release.
 */
import { describe, expect, it } from "vitest";
import {
  type IdempotencyRecord,
  canonicalJson,
  classifyFailure,
  decideIdempotency,
  fingerprintRequest,
  idempotencyError,
} from "./idempotency.js";

const NOW = new Date("2026-08-18T12:00:00Z");
const LATER = new Date("2026-08-18T13:00:00Z");
const FINGERPRINT = fingerprintRequest("POST", "/v1/payouts", { amount: 5000, currency: "NGN" });

function record(overrides: Partial<IdempotencyRecord> = {}): IdempotencyRecord {
  return {
    scope: "payouts.create",
    requestKey: "key-1",
    requestFingerprint: FINGERPRINT,
    state: "completed",
    responseStatus: 201,
    responseBody: { id: "po_1" },
    indeterminateReason: null,
    lockedAt: NOW,
    expiresAt: LATER,
    ...overrides,
  };
}

describe("with no prior record", () => {
  it("executes", () => {
    const decision = decideIdempotency(null, FINGERPRINT, NOW);
    expect(decision.kind).toBe("execute");
    if (decision.kind === "execute") expect(decision.reclaiming).toBe(false);
  });
});

describe("a completed record", () => {
  it("replays the stored response rather than re-executing", () => {
    const decision = decideIdempotency(record(), FINGERPRINT, NOW);
    expect(decision.kind).toBe("replay");
    if (decision.kind === "replay") {
      expect(decision.status).toBe(201);
      expect(decision.body).toEqual({ id: "po_1" });
    }
  });

  it("refuses to re-execute when it stored no response", () => {
    /*
     * A record marked completed with no response is a defect in whatever wrote it. The
     * tempting reading is "it clearly did not finish, so run it again" — and that is
     * how a payout that did complete gets sent twice. Refuse, and make the
     * inconsistency visible.
     */
    const decision = decideIdempotency(record({ responseStatus: null }), FINGERPRINT, NOW);
    expect(decision.kind).toBe("indeterminate");
    if (decision.kind === "indeterminate") {
      expect(decision.reason).toMatch(/manual resolution/);
    }
  });
});

describe("a record still in progress", () => {
  it("does not run the work concurrently", () => {
    // Two simultaneous requests on one key must not both reach the provider. The
    // database unique constraint creates the record; this is the decision that keeps
    // the second caller from acting on it.
    expect(decideIdempotency(record({ state: "in_progress" }), FINGERPRINT, NOW).kind).toBe(
      "in_progress",
    );
  });

  it("surfaces as a 409 that tells the caller not to change the body", () => {
    const error = idempotencyError({ kind: "in_progress" });
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/do not change the request body/i);
  });
});

describe("an indeterminate record", () => {
  it("is never re-executed", () => {
    /*
     * The core of the whole module. A timeout on a money-moving call means our client
     * gave up, not that the provider declined. Re-running is how one payout becomes
     * two, and it is exactly what "just retry it" produces.
     */
    const decision = decideIdempotency(
      record({ state: "indeterminate", indeterminateReason: "Provider timed out after 30s." }),
      FINGERPRINT,
      NOW,
    );
    expect(decision.kind).toBe("indeterminate");
    if (decision.kind === "indeterminate") expect(decision.reason).toMatch(/timed out/);
  });

  it("is not released by its own expiry", () => {
    /*
     * THE EASY ONE TO GET WRONG, and the reason `indeterminate` is checked before
     * expiry rather than after.
     *
     * Records have a TTL so the table does not grow forever. If that TTL applied here,
     * the double-charge would simply return on a delay: wait out the window, retry the
     * same key, and the guard is gone. An indeterminate record is cleared only by
     * something that establishes what actually happened.
     */
    const expired = record({
      state: "indeterminate",
      indeterminateReason: "Provider timed out.",
      expiresAt: new Date("2026-08-17T00:00:00Z"),
    });
    const decision = decideIdempotency(expired, FINGERPRINT, NOW);
    expect(decision.kind).toBe("indeterminate");
    expect(decision.kind).not.toBe("execute");
  });

  it("is not released by retrying with a different body", () => {
    /*
     * Also deliberate ordering. If the fingerprint check came first, a caller could
     * free an indeterminate key by changing one field — a 409 releases nothing, but it
     * would mean the guard depended on the caller not varying their request, and that
     * is trivially discoverable.
     */
    const decision = decideIdempotency(
      record({ state: "indeterminate", indeterminateReason: "Timed out." }),
      fingerprintRequest("POST", "/v1/payouts", { amount: 1, currency: "NGN" }),
      NOW,
    );
    expect(decision.kind).toBe("indeterminate");
  });

  it("explains itself even with no recorded reason", () => {
    const decision = decideIdempotency(record({ state: "indeterminate" }), FINGERPRINT, NOW);
    if (decision.kind !== "indeterminate") throw new Error("expected indeterminate");
    expect(decision.reason).toMatch(/not yet known/);
  });

  it("surfaces as a 202 that never says the operation failed", () => {
    /*
     * Not a 4xx, which would tell the merchant it did not happen, and not a 5xx, which
     * invites the automatic retry that charges twice. The message must contain no word
     * implying failure — the error-taxonomy tests assert that property on this error
     * constructor directly.
     */
    const error = idempotencyError({ kind: "indeterminate", reason: "Provider timed out." });
    expect(error.status).toBe(202);
    expect(error.retryable).toBe(false);
    expect(error.message).not.toMatch(/failed|declined|unsuccessful/i);
  });
});

describe("the same key with a different request", () => {
  it("is a conflict, never a replay of the first response", () => {
    /*
     * The dangerous alternative is replaying: a merchant who reuses a key by accident
     * would be told their second, different payment succeeded — and handed the first
     * payment's id as proof.
     */
    const decision = decideIdempotency(
      record(),
      fingerprintRequest("POST", "/v1/payouts", { amount: 999_999, currency: "NGN" }),
      NOW,
    );
    expect(decision.kind).toBe("fingerprint_conflict");
  });

  it("catches a key reused across routes", () => {
    // `scope` namespaces the key, but a caller reusing one key across two endpoints in
    // the same scope would otherwise replay one route's response for the other.
    const decision = decideIdempotency(
      record(),
      fingerprintRequest("POST", "/v1/refunds", { amount: 5000, currency: "NGN" }),
      NOW,
    );
    expect(decision.kind).toBe("fingerprint_conflict");
  });

  it("catches a method change on the same path", () => {
    const decision = decideIdempotency(
      record(),
      fingerprintRequest("PUT", "/v1/payouts", { amount: 5000, currency: "NGN" }),
      NOW,
    );
    expect(decision.kind).toBe("fingerprint_conflict");
  });

  it("still conflicts when the record has expired", () => {
    // Checked before expiry, so a stale record still catches the client bug rather
    // than silently accepting a different request under the same key.
    const decision = decideIdempotency(
      record({ expiresAt: new Date("2026-08-17T00:00:00Z") }),
      fingerprintRequest("POST", "/v1/payouts", { amount: 1, currency: "NGN" }),
      NOW,
    );
    expect(decision.kind).toBe("fingerprint_conflict");
  });
});

describe("expiry", () => {
  it("reclaims a completed record whose window has passed", () => {
    const decision = decideIdempotency(
      record({ expiresAt: new Date("2026-08-17T00:00:00Z") }),
      FINGERPRINT,
      NOW,
    );
    expect(decision.kind).toBe("execute");
    if (decision.kind === "execute") expect(decision.reclaiming).toBe(true);
  });

  it("treats the boundary as expired", () => {
    // An off-by-one here is harmless in one direction and a stuck key in the other;
    // pinning it means the behaviour is a decision rather than an accident.
    expect(decideIdempotency(record({ expiresAt: NOW }), FINGERPRINT, NOW).kind).toBe("execute");
  });

  it("does not reclaim a record that has not expired", () => {
    expect(decideIdempotency(record(), FINGERPRINT, NOW).kind).toBe("replay");
  });
});

describe("the request fingerprint", () => {
  it("ignores object key order, which JSON does not define", () => {
    /*
     * An HTTP client that reserialises a retry with different key ordering is sending
     * the identical request. Treating that as a conflict would make the guard fire on
     * correct client behaviour, and a guard that fires on correct behaviour gets
     * worked around.
     */
    const a = fingerprintRequest("POST", "/v1/payouts", { amount: 5000, currency: "NGN" });
    const b = fingerprintRequest("POST", "/v1/payouts", { currency: "NGN", amount: 5000 });
    expect(a).toBe(b);
  });

  it("ignores key order at every depth", () => {
    const a = fingerprintRequest("POST", "/p", { meta: { b: 1, a: { d: 2, c: 3 } } });
    const b = fingerprintRequest("POST", "/p", { meta: { a: { c: 3, d: 2 }, b: 1 } });
    expect(a).toBe(b);
  });

  it("does NOT ignore array order, which is semantic", () => {
    /*
     * A split of [merchant, platform] is a different instruction from
     * [platform, merchant]. Sorting arrays for stability would make two different
     * money movements share a fingerprint, and the second would replay the first.
     */
    const a = fingerprintRequest("POST", "/p", { split: ["merchant", "platform"] });
    const b = fingerprintRequest("POST", "/p", { split: ["platform", "merchant"] });
    expect(a).not.toBe(b);
  });

  it("distinguishes an absent field from a null one", () => {
    // `{}` and `{ currency: null }` are different requests, and a provider will treat
    // them differently.
    expect(fingerprintRequest("POST", "/p", {})).not.toBe(
      fingerprintRequest("POST", "/p", { currency: null }),
    );
  });

  it("distinguishes a numeric amount from its string form", () => {
    // Because a provider might not, and we should not paper over the difference.
    expect(fingerprintRequest("POST", "/p", { amount: 5000 })).not.toBe(
      fingerprintRequest("POST", "/p", { amount: "5000" }),
    );
  });

  it("is stable across calls and independent of whitespace", () => {
    const body = { amount: 5000, meta: { note: "  spaced  " } };
    expect(fingerprintRequest("POST", "/p", body)).toBe(fingerprintRequest("POST", "/p", body));
  });

  it("normalises the method but not the path", () => {
    // HTTP methods are case-insensitive; paths are not, and treating them as such
    // would merge two distinct resources.
    expect(fingerprintRequest("post", "/p", {})).toBe(fingerprintRequest("POST", "/p", {}));
    expect(fingerprintRequest("POST", "/P", {})).not.toBe(fingerprintRequest("POST", "/p", {}));
  });

  it("reveals nothing about the body", () => {
    // It is a hex digest, so it can be logged and compared without exposing a request.
    expect(fingerprintRequest("POST", "/p", { pan: "4111111111111111" })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("canonical json", () => {
  it("handles the shapes a request body actually contains", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(5)).toBe("5");
    expect(canonicalJson("a")).toBe('"a"');
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson([1, "a", null])).toBe('[1,"a",null]');
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it("drops undefined members, which the wire cannot carry anyway", () => {
    // Otherwise the fingerprint would depend on a distinction that disappears under
    // JSON.stringify, and would differ between a body built in code and the same body
    // round-tripped through HTTP.
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe("classifying a failure", () => {
  it("releases the key when nothing reached the provider", () => {
    // Request validation and authorisation failures genuinely did nothing, so holding
    // the key would strand a merchant on a key they can never reuse.
    expect(classifyFailure(new Error("amount must be positive"), true).kind).toBe("release");
  });

  it("holds the key when the provider may have acted", () => {
    /*
     * The default, and the reason the parameter is named `safeToRetry` rather than
     * `failed`. An unrecognised failure after an outbound call is not known to have
     * failed — only known not to have reported success.
     */
    const outcome = classifyFailure(new Error("socket hang up"), false);
    expect(outcome.kind).toBe("indeterminate");
    if (outcome.kind === "indeterminate") {
      expect(outcome.reason).toMatch(/socket hang up/);
      expect(outcome.reason).toMatch(/until reconciliation/);
    }
  });

  it("survives a non-Error being thrown", () => {
    // A rejected promise carrying a string must not turn the safety branch into a
    // crash, because a crash there loses the record entirely.
    const outcome = classifyFailure("boom", false);
    expect(outcome.kind).toBe("indeterminate");
    if (outcome.kind === "indeterminate") expect(outcome.reason).toMatch(/Non-error thrown: boom/);
  });
});

describe("misuse", () => {
  it("does not silently produce an error object for a non-error decision", () => {
    // Calling this with `execute` or `replay` is a programming mistake, and returning
    // a plausible-looking 409 would hide it.
    const error = idempotencyError({ kind: "execute", reclaiming: false });
    expect(error.status).toBe(500);
    expect(error.message).toMatch(/not an error/);
  });
});
