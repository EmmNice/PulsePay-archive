/**
 * The webhook simulator: what it builds, and what it refuses.
 *
 * ## Why it exists
 *
 * 9PSB's instruction was literal — *"Please simulate this on your end."* Their sandbox
 * never approves a wallet upgrade, so the `Completed` and `Declined` branches of the
 * Tier 2 flow have never executed against a real delivery. Those branches grant a
 * tier, raise a balance cap, unlock a virtual card and re-rate compliance risk. Their
 * first execution should not be against a live customer at go-live.
 *
 * ## What is actually being tested here
 *
 * Two things, and the second matters more than the first.
 *
 *   1. The payloads match 9PSB's documented bodies byte for byte — particularly the
 *      camelCase `accountNumber`, which is what distinguishes an upgrade from a money
 *      event, and the "Account upgraded to tierX" wording the granted tier is parsed
 *      out of.
 *   2. The REFUSALS. This tool writes a row into the webhook receipt log that is
 *      indistinguishable from a genuine 9PSB delivery. That log is the evidence used
 *      to answer "did the provider tell us, and when" in a dispute or an audit, so a
 *      tool able to forge entries destroys the value of every real entry. The
 *      production guard is the most important line in the module.
 */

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

/**
 * Re-imported per case, because `isProduction` is resolved at import time in `env.ts`.
 * That is the behaviour under test: a guard that could be flipped by mutating
 * `process.env` after boot would not be a guard.
 */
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

/** 9PSB's ack, which the real endpoint returns and the simulator checks for. */
const ACK = { success: true, status: "success", code: "00", message: "Acknowledged" };

/** Captures the request instead of making one. */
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
    /*
     * Money events use lower-case `accountnumber`; upgrades use camelCase. The parser
     * keys detection on exactly that difference, so a lower-case key here would be
     * classified as a credit with no amount — a completely different code path.
     */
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
    // `parsePsbUpgradedTier` reads the granted tier out of this string. Hardcoding 2
    // would record an approved Tier 3 review as Tier 2 and cap the customer silently.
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
    /*
     * Loopback rather than the public hostname: looping out through the load balancer
     * and back would make a test of our own handler depend on external DNS and TLS.
     */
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
    /*
     * The authentication path is not bypassed — we simply hold the key too. Calling
     * `applyAccountUpgrade` directly instead would skip the receipt log, the
     * idempotency mutex, the confirm() re-check and the ack shape, which are the parts
     * most likely to be wrong.
     */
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
    // A wrong ack means 9PSB treat every real delivery as failed and retry. Checking it
    // here is free and turns a silent integration fault into a visible one.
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
      // Upper-case status — what the v3 PDF showed, and what their guide contradicts.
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
    /*
     * The most important assertion in the file.
     *
     * Not refused because promoting a tier is beyond an administrator — the KYC Tier
     * Override does exactly that, openly and with an audit trail. Refused because this
     * writes a row into the webhook receipt log indistinguishable from a genuine 9PSB
     * delivery, and that log is the evidence used to establish what the provider told
     * us and when. A tool that can forge entries in it devalues every real entry.
     */
    const m = await load({ ...SANDBOX_ENV, NODE_ENV: "production" });
    const { impl, calls } = captureFetch();
    await expect(
      m.simulatePsbUpgradeWebhook({
        event: "upgrade_completed",
        accountNumber: "1100068645",
        fetchImpl: impl,
      }),
    ).rejects.toThrow(m.SimulationRefused);
    // And it did not reach the network at all.
    expect(calls).toHaveLength(0);
  });

  it("refuses production BEFORE reading anything else", async () => {
    // Checked first, so a malformed request in production produces the refusal rather
    // than a validation error that implies it would otherwise have been allowed.
    const m = await load({ ...SANDBOX_ENV, NODE_ENV: "production" });
    await expect(
      m.simulatePsbUpgradeWebhook({ event: "upgrade_completed", accountNumber: "nonsense" }),
    ).rejects.toThrow(/production/i);
  });

  it("refuses when the webhook credentials are absent, rather than 401ing confusingly", async () => {
    // The endpoint fails closed without them, which is correct. Saying so plainly here
    // avoids the assumption that the simulator itself is broken.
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
    // A `{ status: 403 }` result would sit in the same shape as a delivery that merely
    // failed, and the two mean completely different things.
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
    /*
     * Deliberately absent rather than guarded. A tool that fabricates an inbound credit
     * creates naira from nothing, and the only thing between a non-production build of
     * that and a production one is which environment variable was set.
     *
     * The upgrade events change KYC state, which an administrator can already change by
     * hand — so this grants no capability that did not exist, it only exercises a path.
     */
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
    /*
     * The receipt log entry will look genuine, so the audit record is the only thing
     * that distinguishes "we replayed this" from "the provider sent this". It has to
     * exist even if the delivery then fails or times out.
     */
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
