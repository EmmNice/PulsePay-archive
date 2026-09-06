/**
 * The VTpass callback, and why an unauthenticated endpoint is safe here.
 * ─────────────────────────────────────────────────────────────────────────────
 * VTpass publishes no signature, no shared secret and no source IP range for callbacks. So this
 * endpoint is an open POST, and the only thing standing between it and a customer's balance is that
 * the body confers no authority: it names a reference, and everything after that is a
 * server-to-server requery under our own credentials.
 *
 * These tests pin that boundary. The parsing tests matter because a reference we accept too loosely
 * is a reference an attacker can supply; the routing tests matter because a callback that settled
 * anything by itself would be a second money-moving path reachable from the internet.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { callbackType, extractRequestId, isVariationUpdate } = await import("../vtpassCallback");

const SRC = readFileSync(path.join(import.meta.dirname, "..", "vtpassCallback.ts"), "utf8");
const ROUTES = readFileSync(path.join(import.meta.dirname, "..", "..", "routes", "routes.ts"), "utf8");
/** Source with comments stripped, so prose about a risk is not mistaken for the risk. */
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const REF = "202609051030VTA0000000042";

describe("a reference is only accepted if it looks like one of ours", () => {
  it("reads it from data.requestId, which is where VTpass puts it", () => {
    expect(extractRequestId({ type: "transaction-update", data: { requestId: REF } })).toBe(REF);
  });

  it("accepts the snake_case spelling too", () => {
    /*
     * Their documentation says only that the payload has `type` and `data` and to "look out for other
     * parent keys" — it never says where the reference sits. Several plausible locations are read
     * rather than one guessed at, because a missed reference means a customer waits for the sweep.
     */
    expect(extractRequestId({ data: { request_id: REF } })).toBe(REF);
    expect(extractRequestId({ request_id: REF })).toBe(REF);
    expect(extractRequestId({ requestId: REF })).toBe(REF);
    expect(extractRequestId({ data: { content: { transactions: { request_id: REF } } } })).toBe(REF);
  });

  it("trims surrounding whitespace", () => {
    expect(extractRequestId({ data: { requestId: `  ${REF}  ` } })).toBe(REF);
  });

  it("rejects anything that is not a VTpass request id of ours", () => {
    /*
     * The validation IS the filter. Accepting an arbitrary string would let a caller name a 9PSB or
     * Flutterwave reference — or a SQL-ish string — and have us look it up.
     */
    for (const bad of [
      "9PA000000000000042", // another provider's shape
      "FWA42",
      "REFUND-42",
      "202609051030", // date only, no marker
      "VTA0000000042", // marker only, no date
      "202609051030VTX0000000042", // unknown kind letter
      "'; DROP TABLE transactions; --",
      "",
      null,
      undefined,
      42,
      {},
    ]) {
      expect(extractRequestId({ data: { requestId: bad } }), String(bad)).toBeNull();
    }
  });

  it("returns null for a body that is not an object at all", () => {
    expect(extractRequestId(null)).toBeNull();
    expect(extractRequestId(undefined)).toBeNull();
    expect(extractRequestId("nonsense")).toBeNull();
  });

  it("accepts every kind letter the adapter can mint", () => {
    // Airtime, data, electricity, cable. A letter missing here is a callback silently ignored.
    for (const letter of ["A", "D", "E", "C"]) {
      expect(extractRequestId({ data: { requestId: `202609051030VT${letter}0000000042` } })).not.toBeNull();
    }
  });
});

describe("the callback type", () => {
  it("is lowercased and trimmed", () => {
    expect(callbackType({ type: "  Transaction-Update  " })).toBe("transaction-update");
  });

  it("is an empty string when absent, never undefined", () => {
    expect(callbackType({})).toBe("");
    expect(callbackType(null)).toBe("");
  });

  it("recognises a variation-codes update loosely", () => {
    /*
     * Matched on the word rather than an exact constant, because VTpass documents the vocabulary as
     * prose ("Variation codes update") rather than an enumerated value.
     */
    expect(isVariationUpdate("variation-codes-update")).toBe(true);
    expect(isVariationUpdate("variation_update")).toBe(true);
    expect(isVariationUpdate("transaction-update")).toBe(false);
  });

  it("treats an unrecognised type as a transaction update rather than dropping it", () => {
    // Falling through is safe — with no reference it is a no-op — whereas dropping an unknown type
    // would silently ignore a rename on their side.
    expect(isVariationUpdate("something-new")).toBe(false);
  });
});

describe("the body decides nothing", () => {
  it("never reads a status, amount or outcome from the payload", () => {
    /*
     * The core security property. If this handler ever believed the body about what happened, an
     * unauthenticated POST could mark a vend delivered.
     */
    const c = code(SRC);
    expect(c).not.toMatch(/body[\s\S]{0,40}status/i);
    expect(c).not.toMatch(/body[\s\S]{0,40}amount/i);
    expect(c).not.toContain("content.transactions.status");
  });

  it("settles only through the shared settle path", () => {
    // `settleByReference` → `settleVend`, the same function the reconciler sweep calls.
    expect(code(SRC)).toContain("settleByReference(ref");
    for (const forbidden of ["creditWallet", "debitWallet", "refundOnce", "db.update(transactions"]) {
      expect(code(SRC), `the callback must not call ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("does not let a callback trigger the sweep's terminal refund", () => {
    /*
     * `allowTerminalResolution` is the age-based "give up and refund" policy. Reachable from an
     * unauthenticated request, it would be a way to make PulsePay pay out.
     */
    expect(code(SRC)).not.toContain("allowTerminalResolution");
    const settle = readFileSync(path.join(import.meta.dirname, "..", "..", "vtpass-bills.ts"), "utf8");
    // settleByReference must not pass it either.
    const fn = settle.slice(settle.indexOf("export async function settleByReference"));
    expect(fn.slice(0, fn.indexOf("\n}"))).not.toContain("allowTerminalResolution");
  });

  it("requires VTpass to be configured before it will act", () => {
    // Without credentials there is no way to requery, and the body alone is never enough.
    expect(code(SRC)).toContain("vtpassConfigured()");
  });
});

describe("the acknowledgement is exactly what VTpass demands", () => {
  it("replies { response: \"success\" }", () => {
    // Anything else earns five retries of work already in progress.
    expect(code(SRC)).toContain('{ response: "success" }');
  });

  it("acks before doing any work", () => {
    // Their notes ask for a prompt ack ahead of downstream operations.
    const c = code(SRC);
    expect(c.indexOf("res.status(200).json(ACK)")).toBeLessThan(c.indexOf("setImmediate"));
  });

  it("still acks in VTpass's shape if the handler throws", () => {
    const at = ROUTES.indexOf('app.post("/api/webhooks/vtpass"');
    expect(at).toBeGreaterThan(-1);
    expect(ROUTES.slice(at, at + 900)).toContain('res.status(200).json({ response: "success" })');
  });
});

describe("route registration", () => {
  it("is registered BEFORE the generic inbound webhook route", () => {
    /*
     * Express matches in registration order, and `/api/webhooks/:provider` resolves its slug through
     * the INBOUND BANK CREDIT registry. A bill-vend callback reaching that pipeline would point a
     * vend notification at the wallet-crediting path.
     */
    /*
     * Comments stripped first. routes.ts DOCUMENTS the generic route's signature in a comment 1000
     * lines above the real registration, so a raw `indexOf` compares against prose and reports the
     * order backwards — which is exactly what it did on the first run of this test.
     */
    const c = code(ROUTES);
    const mine = c.indexOf('app.post("/api/webhooks/vtpass"');
    const generic = c.indexOf('app.post("/api/webhooks/:provider"');
    expect(mine).toBeGreaterThan(-1);
    expect(generic).toBeGreaterThan(-1);
    expect(mine, "the VTpass route must be registered first").toBeLessThan(generic);
  });

  it("is NOT added to the inbound-credit provider registry", () => {
    const registry = readFileSync(path.join(import.meta.dirname, "..", "registry.ts"), "utf8");
    expect(registry).not.toMatch(/vtpass/i);
  });

  it("carries the IP allowlist, like the other providers' routes", () => {
    const at = ROUTES.indexOf('app.post("/api/webhooks/vtpass"');
    expect(ROUTES.slice(at, at + 120)).toContain("webhookIpAllowlist");
  });

  it("has a reachability probe so the URL can be confirmed before go-live", () => {
    expect(ROUTES).toContain('app.get("/api/webhooks/vtpass/ping"');
  });
});

describe("the delivery is recorded", () => {
  it("writes a receipt row under the receipt_ convention", () => {
    // Same shape as handleInboundWebhook, so the forensic trace already strips the prefix and finds it.
    expect(code(SRC)).toContain("`receipt_${ref");
  });

  it("never logs the payload, only its shape", () => {
    /*
     * A callback body is third-party content and can carry a customer's phone number. The log records
     * the key names so a shape change is visible, and nothing else.
     */
    const c = code(SRC);
    expect(c).toContain("Object.keys");
    expect(c).not.toMatch(/JSON\.stringify\(\s*req\.body/);
  });
});
