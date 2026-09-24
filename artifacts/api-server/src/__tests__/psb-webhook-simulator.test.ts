import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ORIGINAL = { ...process.env };

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.resetModules();
});

async function load(env: Record<string, string | undefined> = {}) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return import("../psbWebhookSimulator");
}

const SANDBOX_ENV = {
  NODE_ENV: "development",
  PSB_WEBHOOK_USERNAME: "hookuser",
  PSB_WEBHOOK_PASSWORD: "hookpass",
  PORT: "5000",
};

const ACK = { success: true, status: "success", code: "00", message: "Acknowledged" };

function captureFetch(response: unknown = ACK, status = 200) {
  const calls: Array<{ url: string; init: any }> = [];
  const impl = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return {
      status,
      json: async () => response,
    } as any;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("the payloads are 9PSB's, exactly", () => {
  it("builds the documented Completed body", async () => {
    const m = await load(SANDBOX_ENV);
    const { impl, calls } = captureFetch();
    const r = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: impl,
    });

    expect(r.payload).toEqual({
      accountNumber: "1100068645",
      status: "Completed",
      message: "Account upgraded to tier2",
    });
    expect(JSON.parse(calls[0].init.body)).toEqual(r.payload);
  });

  it("uses camelCase accountNumber, which is what marks it an upgrade", async () => {
    const m = await load(SANDBOX_ENV);
    const { impl } = captureFetch();
    const r = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: impl,
    });
    expect(Object.keys(r.payload)).toContain("accountNumber");
    expect(Object.keys(r.payload)).not.toContain("accountnumber");
  });

  it("carries no money fields, so it cannot be mistaken for a credit", async () => {
    const m = await load(SANDBOX_ENV);
    const { impl } = captureFetch();
    const r = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: impl,
    });
    for (const moneyKey of ["amount", "nipsessionid", "sourceaccount", "transactionref"]) {
      expect(r.payload).not.toHaveProperty(moneyKey);
    }
  });

  it("states the tier in the message, because wallet_upgrade serves both 2 and 3", async () => {
    const m = await load(SANDBOX_ENV);
    const { impl } = captureFetch();
    const t3 = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      tier: 3,
      fetchImpl: impl,
    });
    expect(t3.payload.message).toBe("Account upgraded to tier3");
  });

  it("builds the documented Declined body with a free-text reason", async () => {
    const m = await load(SANDBOX_ENV);
    const { impl } = captureFetch();
    const r = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_declined",
      accountNumber: "1100068645",
      reason: "ID document was not legible.",
      fetchImpl: impl,
    });
    expect(r.payload).toEqual({
      accountNumber: "1100068645",
      status: "Declined",
      message: "ID document was not legible.",
    });
  });
});

describe("it goes through the real endpoint, not around it", () => {
  it("posts to this server's own webhook URL over the loopback", async () => {
    const m = await load(SANDBOX_ENV);
    const { impl, calls } = captureFetch();
    await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: impl,
    });
    expect(calls[0].url).toBe("http://127.0.0.1:5000/api/webhooks/psb");
  });

  it("presents the same Basic Auth credential 9PSB use", async () => {
    const m = await load(SANDBOX_ENV);
    const { impl, calls } = captureFetch();
    await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: impl,
    });
    const expected = `Basic ${Buffer.from("hookuser:hookpass").toString("base64")}`;
    expect(calls[0].init.headers.authorization).toBe(expected);
  });

  it("reports whether the ack shape came back correct", async () => {
    const m = await load(SANDBOX_ENV);
    const good = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: captureFetch(ACK).impl,
    });
    expect(good.ackShapeCorrect).toBe(true);

    const bad = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: captureFetch({ ...ACK, status: "SUCCESS" }).impl,
    });
    expect(bad.ackShapeCorrect).toBe(false);
  });

  it("surfaces a non-200 rather than pretending it worked", async () => {
    const m = await load(SANDBOX_ENV);
    const r = await m.simulatePsbUpgradeWebhook({
      event: "upgrade_completed",
      accountNumber: "1100068645",
      fetchImpl: captureFetch({ success: false }, 401).impl,
    });
    expect(r.status).toBe(401);
    expect(r.ackShapeCorrect).toBe(false);
  });
});

describe("what it refuses", () => {
  it("REFUSES in production, and says why", async () => {
    const m = await load({ ...SANDBOX_ENV, NODE_ENV: "production" });
    const { impl, calls } = captureFetch();
    await expect(
      m.simulatePsbUpgradeWebhook({
        event: "upgrade_completed",
        accountNumber: "1100068645",
        fetchImpl: impl,
      }),
    ).rejects.toThrow(m.SimulationRefused);
    expect(calls).toHaveLength(0);
  });

  it("refuses production BEFORE reading anything else", async () => {
    const m = await load({ ...SANDBOX_ENV, NODE_ENV: "production" });
    await expect(
      m.simulatePsbUpgradeWebhook({ event: "upgrade_completed", accountNumber: "nonsense" }),
    ).rejects.toThrow(/production/i);
  });

  it("refuses when the webhook credentials are absent, rather than 401ing confusingly", async () => {
    const m = await load({
      ...SANDBOX_ENV,
      PSB_WEBHOOK_USERNAME: undefined,
      PSB_WEBHOOK_PASSWORD: undefined,
    });
    await expect(
      m.simulatePsbUpgradeWebhook({ event: "upgrade_completed", accountNumber: "1100068645" }),
    ).rejects.toThrow(/PSB_WEBHOOK_USERNAME/);
  });

  it.each(["", "123", "11000686451", "abcdefghij", "1100 068645"])(
    "refuses a malformed account number: %s",
    async (acct) => {
      const m = await load(SANDBOX_ENV);
      await expect(
        m.simulatePsbUpgradeWebhook({ event: "upgrade_completed", accountNumber: acct }),
      ).rejects.toThrow(/10-digit/);
    },
  );

  it("throws rather than returning an error result, so a refusal cannot read as a delivery", async () => {
    const m = await load({ ...SANDBOX_ENV, NODE_ENV: "production" });
    const outcome = await m
      .simulatePsbUpgradeWebhook({ event: "upgrade_completed", accountNumber: "1100068645" })
      .then(() => "resolved")
      .catch((e) => (e instanceof m.SimulationRefused ? "refused" : "other"));
    expect(outcome).toBe("refused");
  });
});

describe("money is not simulatable, by construction", () => {
  const SRC = readFileSync(join(import.meta.dirname, "..", "psbWebhookSimulator.ts"), "utf8");

  it("builds no credit or reversal payload", () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/nipsessionid|sourceaccount|transactionref|amountpaid/);
    expect(code).not.toMatch(/bank_credit|RVSL/);
  });

  it("offers exactly two events", () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).toMatch(/SimulatableEvent\s*=\s*"upgrade_completed"\s*\|\s*"upgrade_declined"/);
  });

  it("the route refuses anything else with an explanation", () => {
    const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
    const at = routes.indexOf('"/api/admin/diag/psb/simulate-upgrade-webhook"');
    expect(at).toBeGreaterThan(-1);
    const body = routes.slice(at, at + 3500);
    expect(body).toContain("UNSUPPORTED_EVENT");
    expect(body).toContain("isSuperAdminMiddleware");
  });

  it("the route audits BEFORE delivering", () => {
    const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
    const at = routes.indexOf('"/api/admin/diag/psb/simulate-upgrade-webhook"');
    const body = routes.slice(at, at + 3500);
    const auditAt = body.indexOf("ADMIN_PSB_WEBHOOK_SIMULATED");
    const sendAt = body.indexOf("simulatePsbUpgradeWebhook(");
    expect(auditAt).toBeGreaterThan(-1);
    expect(sendAt).toBeGreaterThan(-1);
    expect(auditAt).toBeLessThan(sendAt);
  });
});
