/**
 * A webhook may say what happened. It may not say how much.
 *
 * ## The finding
 *
 * `handleInboundWebhook` promised, in its own file header, that "the
 * provider-stated amount wins over the webhook-stated amount". The code was:
 *
 *     const authoritativeAmount = confirmation.amount ?? evt.amount;
 *
 * The `??` was the hole. The webhook's amount won whenever the provider's
 * confirmation did not carry one — which is exactly the case where we know least.
 *
 * It was reachable because 9PSB's `confirm()` derived `confirmed` from the
 * response ENVELOPE alone:
 *
 *     const confirmed = code === "00" || status === "SUCCESS";
 *     return { confirmed, amount: str(d.amount) ?? str(d.amountpaid) ?? str(d.transactionAmount), ... };
 *
 * No check that `data` was non-empty, that it described the session we asked
 * about, or that an amount came back at all. A success envelope with `data: {}` —
 * or with the amount under a key we do not read — produced
 * `confirmed: true, amount: undefined`, and the handler then credited a figure
 * that came from the request body.
 *
 * 9PSB's webhook auth is HTTP Basic with a credential we choose, so anyone holding
 * it could name the amount. And `amountsDiffer` returned `false` when either side
 * was missing, so the mismatch warning that exists to catch this stayed silent on
 * precisely this path.
 *
 * Two other things in the same pass:
 *   - `FlutterwaveInboundWebhook.enabled` checked FLW_SECRET_KEY while
 *     `authenticate()` needs FLW_SECRET_HASH, so a half-configured deployment
 *     answered 401 to every genuine delivery instead of 503.
 *   - The card-issuer webhook skipped replay protection entirely when the payload
 *     carried no reference field.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/** What the fake 9PSB requery will answer. */
let requeryResponse: any = {};
let requeryCalls: Array<{ account: string; session: string }> = [];

vi.mock("../../psb-waas.js", () => ({
  notificationRequery: async (account: string, session: string) => {
    requeryCalls.push({ account, session });
    return requeryResponse;
  },
  upgradeStatus: async () => ({ status: "SUCCESS", data: { status: "APPROVED" } }),
}));

vi.mock("../../security.js", () => ({
  verifyPsbWebhookBasicAuth: () => true,
}));

const { PsbInboundWebhook } = await import("../PsbInboundWebhook.js");

const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const provider = new PsbInboundWebhook();

/** A normalised inflow, as `parse()` would produce it. */
const inflow = (over: Record<string, unknown> = {}) => ({
  kind: "bank_credit" as const,
  providerRef: "SESSION-1",
  accountNumber: "1234567890",
  // What the WEBHOOK BODY claimed. This is the attacker-controlled number.
  amount: "5000000.00",
  currency: "NGN",
  raw: {},
  ...over,
});

beforeEach(() => {
  requeryResponse = {};
  requeryCalls = [];
});

describe("9PSB confirmation must price the inflow", () => {
  it("refuses a success envelope that carries no amount", async () => {
    // The exploit shape: 9PSB says "00" but tells us nothing about the money.
    requeryResponse = { responseCode: "00", status: "SUCCESS", data: {} };
    const c = await provider.confirm(inflow());
    expect(c.confirmed).toBe(false);
    expect(c.message).toMatch(/no amount/i);
  });

  it("refuses a success envelope with no data at all", async () => {
    requeryResponse = { responseCode: "00", status: "SUCCESS" };
    expect((await provider.confirm(inflow())).confirmed).toBe(false);
  });

  it("refuses an amount under a key we do not read, rather than guessing", async () => {
    requeryResponse = { responseCode: "00", data: { totalValue: "1000.00" } };
    const c = await provider.confirm(inflow());
    expect(c.confirmed).toBe(false);
    expect(c.amount).toBeUndefined();
  });

  it("confirms and returns the provider's amount when it is there", async () => {
    requeryResponse = { responseCode: "00", data: { amount: "1000.00" } };
    const c = await provider.confirm(inflow());
    expect(c.confirmed).toBe(true);
    expect(c.amount).toBe("1000.00");
    // Never the webhook's figure.
    expect(c.amount).not.toBe("5000000.00");
  });

  it("accepts the alternative amount keys 9PSB documents", async () => {
    for (const key of ["amount", "amountpaid", "transactionAmount"]) {
      requeryResponse = { responseCode: "00", data: { [key]: "250.50" } };
      const c = await provider.confirm(inflow());
      expect(c.confirmed, key).toBe(true);
      expect(c.amount, key).toBe("250.50");
    }
  });

  it("still refuses a genuine decline", async () => {
    requeryResponse = { responseCode: "51", status: "FAILED", data: { amount: "1000.00" } };
    expect((await provider.confirm(inflow())).confirmed).toBe(false);
  });
});

describe("9PSB confirmation must be about the transfer we asked about", () => {
  it("refuses a response describing a different session", async () => {
    requeryResponse = {
      responseCode: "00",
      data: { sessionId: "SOMEONE-ELSES-SESSION", amount: "1000.00" },
    };
    const c = await provider.confirm(inflow());
    expect(c.confirmed).toBe(false);
    expect(c.message).toMatch(/SOMEONE-ELSES-SESSION/);
  });

  it("refuses a response describing a different account", async () => {
    requeryResponse = {
      responseCode: "00",
      data: { accountNumber: "9999999999", amount: "1000.00" },
    };
    const c = await provider.confirm(inflow());
    expect(c.confirmed).toBe(false);
    expect(c.message).toMatch(/9999999999/);
  });

  it("accepts a matching echo under any of the spellings 9PSB uses", async () => {
    for (const key of ["sessionId", "sessionID", "nipsessionid", "transactionref", "externalreference"]) {
      requeryResponse = { responseCode: "00", data: { [key]: "SESSION-1", amount: "1000.00" } };
      expect((await provider.confirm(inflow())).confirmed, key).toBe(true);
    }
    for (const key of ["accountNumber", "accountnumber", "accountnumbser"]) {
      requeryResponse = { responseCode: "00", data: { [key]: "1234567890", amount: "1000.00" } };
      expect((await provider.confirm(inflow())).confirmed, key).toBe(true);
    }
  });

  it("asks about the account and session from the event, not the body", async () => {
    requeryResponse = { responseCode: "00", data: { amount: "1000.00" } };
    await provider.confirm(inflow());
    expect(requeryCalls).toEqual([{ account: "1234567890", session: "SESSION-1" }]);
  });

  it("will not requery without both identifiers", async () => {
    expect((await provider.confirm(inflow({ accountNumber: undefined }))).confirmed).toBe(false);
    expect((await provider.confirm(inflow({ providerRef: "" }))).confirmed).toBe(false);
    expect(requeryCalls).toHaveLength(0);
  });
});

describe("the generic handler has no webhook-amount fallback left", () => {
  const src = read("webhooks/handleInboundWebhook.ts");

  it("credits only the confirmed amount", () => {
    expect(src).not.toContain("confirmation.amount ?? evt.amount");
    expect(src).toContain("const authoritativeAmount = confirmation.amount;");
  });

  it("records a confirmation without an amount as a failure to reconcile", () => {
    expect(src).toContain('markLog("failed", "no_confirmed_amount")');
  });

  it("treats a one-sided missing amount as a mismatch worth warning about", () => {
    const at = src.indexOf("function amountsDiffer");
    const body = src.slice(at, src.indexOf("\n}", at));
    expect(body).toContain("if (!a && !b) return false;");
    expect(body).toContain("if (!a || !b) return true;");
  });
});

describe("Flutterwave reports itself configured only when it can verify", () => {
  const src = read("webhooks/FlutterwaveInboundWebhook.ts");

  it("requires the webhook hash, not just the API key", () => {
    const at = src.indexOf("get enabled()");
    const body = src.slice(at, src.indexOf("\n  }", at));
    expect(body).toContain("FLW_SECRET_HASH");
    expect(body).toContain("flw.flutterwaveEnabled");
  });
});

/**
 * Card-issuer state events cannot be replayed.
 *
 * ## Why this block was rewritten
 *
 * It read the previous card issuer's inline webhook handler in `routes.ts`, which was deleted
 * with that issuer on 2026-09-07. Three properties were pinned there and only one of them
 * belonged to that vendor:
 *
 *   1. A state event with no reference still deduplicates. That handler skipped replay
 *      protection entirely when the payload carried no reference — so a captured
 *      `customer.kyc.approved` was replayable forever, restoring a tier compliance had revoked.
 *   2. The fallback identity is a hash of the SIGNED BODY, because that issuer's signature
 *      covered the body and nothing else — no nonce, no timestamp — making a byte-identical
 *      replay the exact thing to catch.
 *   3. A KYC approval claimed by a webhook is confirmed with the ISSUER before any tier rises,
 *      and a mismatch is recorded as an attempted bypass.
 *
 * (1) and (2) are properties of any card webhook and are now asserted against the surviving
 * one. (3) went with its handler: the current issuer sends no KYC events — card eligibility is
 * pulled from `provider_customers` by `cards/kycSync.ts`, which asks the issuer directly rather
 * than believing a delivery — so there is no "trust a webhook's KYC claim" path left to guard.
 * That is a stronger position than the guard was, and `cards/__tests__/kycSync.test.ts` covers
 * the pull.
 */
describe("card-issuer state events cannot be replayed", () => {
  const events = read("payment/adapters/swerv/webhookEvents.ts");

  it("gives a state event an identity even when the payload carries no reference", () => {
    /*
     * The replacement for "no longer skips dedupe when the payload has no reference". The
     * identity is composed from the card id plus the status and timestamp, so a state event is
     * deduplicable without a reference field ever being present.
     */
    expect(events).toContain('return ["state", event, id, str(data.status), str(data.updated_at)].join("|");');

    // And an event kind nobody anticipated still gets one, rather than defaulting to undeduped.
    expect(events).toContain('return ["generic", event, id, str(data.status), str(data.updated_at)].join("|");');
  });

  it("falls back to a hash of the signed body when there is no identity at all", () => {
    // A byte-identical replay is what has to be caught when the signature covers the body and
    // nothing else — no nonce, no timestamp.
    expect(events).toMatch(/createHash\("sha256"\)/);
    expect(events).toMatch(/body/i);
  });

  it("never lets a redelivery be treated as a new event by returning no key", () => {
    /*
     * The dangerous shape is a derivation that can answer "no identity" and a caller that reads
     * that as "process it". `compose` is unconditional once an identity exists, and the body
     * hash is the floor — so there is no path that yields an unkeyed event.
     */
    const at = events.indexOf("function compose(");
    expect(at).toBeGreaterThan(-1);
    expect(events.slice(at, at + 400)).toContain("createHash(");
  });

  it("raises a tier only from a pulled issuer verdict, never from a webhook's claim", () => {
    /*
     * The invariant that outlived the handler. A webhook saying "this customer is approved" is
     * not evidence; the issuer is asked directly and the answer is recorded in
     * `provider_customers`. Asserted against the sync module, which is where that now happens.
     */
    const kycSync = read("cards/kycSync.ts");
    expect(kycSync).toContain("cardIssuerFor(");
    // It reads the issuer's own verdict rather than accepting an inbound assertion.
    expect(kycSync).toMatch(/getCardCustomer|cardEligible/);
  });
});
