import fs from "fs";
import path from "path";

import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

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

const inflow = (over: Record<string, unknown> = {}) => ({
  kind: "bank_credit" as const,
  providerRef: "SESSION-1",
  accountNumber: "1234567890",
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

describe("card-issuer state events cannot be replayed", () => {
  const events = read("payment/adapters/swerv/webhookEvents.ts");

  it("gives a state event an identity even when the payload carries no reference", () => {
    expect(events).toContain('return ["state", event, id, str(data.status), str(data.updated_at)].join("|");');

    expect(events).toContain('return ["generic", event, id, str(data.status), str(data.updated_at)].join("|");');
  });

  it("falls back to a hash of the signed body when there is no identity at all", () => {
    expect(events).toMatch(/createHash\("sha256"\)/);
    expect(events).toMatch(/body/i);
  });

  it("never lets a redelivery be treated as a new event by returning no key", () => {
    const at = events.indexOf("function compose(");
    expect(at).toBeGreaterThan(-1);
    expect(events.slice(at, at + 400)).toContain("createHash(");
  });

  it("raises a tier only from a pulled issuer verdict, never from a webhook's claim", () => {
    const kycSync = read("cards/kycSync.ts");
    expect(kycSync).toContain("cardIssuerFor(");
    expect(kycSync).toMatch(/getCardCustomer|cardEligible/);
  });
});
