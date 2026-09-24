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

const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

describe("an unclassifiable payload that mentions money", () => {
  it("is unrecognised, not ignored", async () => {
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
    expect(parse({ ping: true }).kind).toBe("ignored");
    expect(parse({ message: "hello", status: undefined }).kind).toBe("ignored");
  });

  it("treats a zero or unparseable amount as no money", () => {
    expect(parse({ amount: "0", x: 1 }).kind).toBe("ignored");
    expect(parse({ amount: "0.00", x: 1 }).kind).toBe("ignored");
    expect(parse({ amount: "abc", x: 1 }).kind).toBe("ignored");
  });

  it("does not disturb the three shapes that were already understood", () => {
    expect(
      parse({ amount: "1000.00", accountnumber: "1234567890", nipsessionid: "S1" }).kind,
    ).toBe("bank_credit");
    expect(parse({ amount: "1000.00", accountnumbser: "1234567890" }).kind).toBe("bank_credit");
    expect(parse({ accountNumber: "1234567890", status: "APPROVED" }).kind).toBe("account_upgrade");
    expect(
      parse({ amount: "1000.00", accountnumber: "1234567890", narration: "RVSL-Trf test/DCB063" })
        .kind,
    ).toBe("reversal");
  });
});

describe("the idempotency ref for an unknown payload is stable", () => {
  it("is identical across two redeliveries of the same body", () => {
    const body = { orderSn: "ORDER-1", amount: "2500.00", merchantNo: "M1" };
    const a = parse({ ...body });
    const b = parse({ ...body });
    expect(a.providerRef).toBe(b.providerRef);
    expect(a.providerRef).not.toMatch(/^unknown:\d{10,}$/);
  });

  it("differs for a different body", () => {
    const a = parse({ orderSn: "ORDER-1", amount: "2500.00" });
    const b = parse({ orderSn: "ORDER-2", amount: "2500.00" });
    expect(a.providerRef).not.toBe(b.providerRef);
  });

  it("prefers a real provider identifier when the payload carries one", () => {
    expect(parse({ nipsessionid: "SESSION-9", amount: "10.00", z: 1 }).providerRef).toBe("SESSION-9");
    expect(parse({ orderSn: "OSN-9", amount: "10.00", z: 1 }).providerRef).toBe("OSN-9");
  });
});

describe("the handler refuses to ack an unrecognised money payload", () => {
  const handler = read("webhooks/handleInboundWebhook.ts");

  it("handles unrecognised BEFORE the ignored branch", () => {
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
    expect(branch).not.toContain("provider.ack");
  });

  it("raises a critical alert and records the payload keys", () => {
    const branch = handler.slice(
      handler.indexOf('evt.kind === "unrecognised"'),
      handler.indexOf('evt.kind === "ignored"'),
    );
    expect(branch).toContain("webhook_unrecognised_money");
    expect(branch).toMatch(/Object\.keys/);
  });

  it("does not quarantine it", () => {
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
