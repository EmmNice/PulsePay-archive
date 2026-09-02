/**
 * A payload we do not understand must not be acked as understood.
 *
 * ## The finding
 *
 * `PsbInboundWebhook.detectEvent` classifies three shapes — inflow, account
 * upgrade, reversal — and everything else fell through to:
 *
 *     return { kind: "ignored", providerRef: ... };
 *
 * and `handleInboundWebhook` answers `ignored` with **HTTP 200 and the provider's
 * own success shape**. For a payload that mentions no money that is correct.
 *
 * For one that DOES, it is the worst outcome the system can produce. A 200 tells
 * 9PSB the notification was delivered and understood, so they stop retrying. No
 * wallet is credited. Nothing is flagged. There is no quarantine row, because
 * quarantine is downstream of a classification that never happened. The first
 * sign of trouble is a customer asking where their deposit went, with nothing left
 * to reconstruct it from.
 *
 * This is not a theoretical shape. 9PSB's QR settlement notification is
 * undocumented — the WAAS collection specifies six QR endpoints and not one
 * webhook payload — so a money-bearing shape nobody has seen is precisely what
 * arrives the first time a customer is paid by QR.
 *
 * ## What must be true
 *
 *  - a payload that cannot be classified but states a positive amount is
 *    `unrecognised`, never `ignored`;
 *  - `unrecognised` is answered with a RETRYABLE failure, so the provider keeps
 *    the notification alive;
 *  - a payload with no money is still `ignored` and still acked, because turning
 *    every unknown ping into a critical alert would bury the real one;
 *  - the three known shapes are unaffected;
 *  - the idempotency ref for an unknown payload is STABLE across redeliveries.
 *    It used to be `unknown:${Date.now()}`, which changes every time — harmless
 *    while these were acked and dropped, and not harmless at all once the ref is
 *    what dedupes a retried money-bearing payload.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

vi.mock("../../psb-waas.js", () => ({
  notificationRequery: async () => ({ responseCode: "00", data: { amount: "100.00" } }),
  upgradeStatus: async () => ({ status: "SUCCESS", data: { status: "APPROVED" } }),
}));

vi.mock("../../security.js", () => ({
  verifyPsbWebhookBasicAuth: () => true,
}));

const { PsbInboundWebhook } = await import("../PsbInboundWebhook.js");
const provider = new PsbInboundWebhook();

const parse = (body: any, query: any = {}) =>
  provider.parse({ body, query, headers: {}, rawBody: JSON.stringify(body) } as any);

/** Source with comments stripped, so assertions cannot match a docblock. */
const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

describe("an unclassifiable payload that mentions money", () => {
  it("is unrecognised, not ignored", async () => {
    /*
     * A plausible QR settlement: it names an order and a merchant, and it carries
     * an amount, but it has none of the destination keys `detectEvent` looks for
     * (`accountnumber`, `accountnumbser`, `customer.account.number`). Before the
     * fix this was `ignored` → 200 → money gone.
     */
    const evt = parse({
      orderSn: "999166240905162936528343369569",
      merchantNo: "M0000033800",
      subMerchantNo: "S0000104133",
      amount: "2500.00",
      narration: "QR payment",
    });
    expect(evt.kind).toBe("unrecognised");
  });

  it.each([
    ["a flat amount", { amount: "2500.00", somethingNew: true }],
    ["an order amountpaid", { order: { amountpaid: "1500.00" }, mystery: 1 }],
    ["an order amount", { order: { amount: "1500.00" }, mystery: 1 }],
    ["a transaction amount", { transaction: { amount: "900.00" }, mystery: 1 }],
  ])("catches money stated as %s", (_label, body) => {
    expect(parse(body).kind).toBe("unrecognised");
  });

  it("still ignores a payload that mentions no money", () => {
    /*
     * The distinction has to hold in both directions. If every unknown ping became
     * a critical alert, the one that matters would be buried in the noise — and a
     * heartbeat or a shape 9PSB add later that carries no money genuinely is
     * nothing to do.
     */
    expect(parse({ ping: true }).kind).toBe("ignored");
    expect(parse({ message: "hello", status: undefined }).kind).toBe("ignored");
  });

  it("treats a zero or unparseable amount as no money", () => {
    // Zero is not a credit, and "abc" is not an amount. Neither should raise a
    // critical alert about money that does not exist.
    expect(parse({ amount: "0", x: 1 }).kind).toBe("ignored");
    expect(parse({ amount: "0.00", x: 1 }).kind).toBe("ignored");
    expect(parse({ amount: "abc", x: 1 }).kind).toBe("ignored");
  });

  it("does not disturb the three shapes that were already understood", () => {
    // An inflow: money AND a destination.
    expect(
      parse({ amount: "1000.00", accountnumber: "1234567890", nipsessionid: "S1" }).kind,
    ).toBe("bank_credit");
    // Their documented typo for the same field.
    expect(parse({ amount: "1000.00", accountnumbser: "1234567890" }).kind).toBe("bank_credit");
    // An upgrade: camelCase account plus a status, no money.
    expect(parse({ accountNumber: "1234567890", status: "APPROVED" }).kind).toBe("account_upgrade");
    // A reversal, identified by the narration prefix.
    expect(
      parse({ amount: "1000.00", accountnumber: "1234567890", narration: "RVSL-Trf test/DCB063" })
        .kind,
    ).toBe("reversal");
  });
});

describe("the idempotency ref for an unknown payload is stable", () => {
  it("is identical across two redeliveries of the same body", () => {
    /*
     * `unknown:${Date.now()}` produced a different ref every time, so a retried
     * payload could never be recognised as one already seen. Now derived from the
     * content.
     */
    const body = { orderSn: "ORDER-1", amount: "2500.00", merchantNo: "M1" };
    const a = parse({ ...body });
    const b = parse({ ...body });
    expect(a.providerRef).toBe(b.providerRef);
    expect(a.providerRef).not.toMatch(/^unknown:\d{10,}$/); // not a timestamp
  });

  it("differs for a different body", () => {
    const a = parse({ orderSn: "ORDER-1", amount: "2500.00" });
    const b = parse({ orderSn: "ORDER-2", amount: "2500.00" });
    expect(a.providerRef).not.toBe(b.providerRef);
  });

  it("prefers a real provider identifier when the payload carries one", () => {
    // A hash is the fallback, not the first choice — if 9PSB gave us an id, that
    // is what their retries will be keyed on at their end too.
    expect(parse({ nipsessionid: "SESSION-9", amount: "10.00", z: 1 }).providerRef).toBe("SESSION-9");
    expect(parse({ orderSn: "OSN-9", amount: "10.00", z: 1 }).providerRef).toBe("OSN-9");
  });
});

describe("the handler refuses to ack an unrecognised money payload", () => {
  const handler = read("webhooks/handleInboundWebhook.ts");

  it("handles unrecognised BEFORE the ignored branch", () => {
    /*
     * Order is load-bearing. `ignored` ends in `res.status(200).json(provider.ack(evt))`;
     * if the unrecognised check sat after it, or after the `!evt.providerRef`
     * short-circuit, the money-bearing payload would take the 200 path and the
     * whole fix would be dead code.
     */
    const unrecognisedAt = handler.indexOf('evt.kind === "unrecognised"');
    const ignoredAt = handler.indexOf('evt.kind === "ignored"');
    expect(unrecognisedAt).toBeGreaterThan(-1);
    expect(ignoredAt).toBeGreaterThan(-1);
    expect(unrecognisedAt).toBeLessThan(ignoredAt);
  });

  it("answers with a retryable 5xx, never 200", () => {
    const branch = handler.slice(
      handler.indexOf('evt.kind === "unrecognised"'),
      handler.indexOf('evt.kind === "ignored"'),
    );
    expect(branch).toMatch(/res\.status\(5\d\d\)/);
    expect(branch).not.toContain("status(200)");
    // Acking is the specific thing that must not happen: it is what tells the
    // provider to stop retrying.
    expect(branch).not.toContain("provider.ack");
  });

  it("raises a critical alert and records the payload keys", () => {
    const branch = handler.slice(
      handler.indexOf('evt.kind === "unrecognised"'),
      handler.indexOf('evt.kind === "ignored"'),
    );
    expect(branch).toContain("webhook_unrecognised_money");
    // Without the keys there is nothing to act on — the whole point of the alert
    // is to tell somebody what shape arrived.
    expect(branch).toMatch(/Object\.keys/);
  });

  it("does not quarantine it", () => {
    /*
     * `quarantineInboundCredit`'s amount column is contractually the
     * PROVIDER-CONFIRMED figure, and an unclassifiable payload is by definition
     * one we could not confirm. Writing the claimed number there would hand an
     * operator an unverified amount in a field whose entire meaning is that it has
     * been verified — which is how a made-up figure gets credited by hand.
     */
    const branch = handler.slice(
      handler.indexOf('evt.kind === "unrecognised"'),
      handler.indexOf('evt.kind === "ignored"'),
    );
    expect(branch).not.toContain("quarantineInboundCredit");
  });

  it("is registered as a critical severity event", () => {
    const telemetry = read("securityTelemetry.ts");
    expect(telemetry).toMatch(/webhook_unrecognised_money:\s*"critical"/);
  });
});
