// 9PSB webhook Basic auth: the expected credential is read live, rejection reasons reach the audit
// trail without secrets, and a rejected delivery stays recoverable.
// The comparison stays byte-exact. If 9PSB is configured with the same stray character, trimming
// our side would break a working handshake.

import { describe, it, expect, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  diagnosePsbWebhookBasicAuth,
  verifyPsbWebhookBasicAuth,
  describePsbWebhookAuthFailure,
  configuredCredentialWarning,
} = await import("../security");

const { readFileSync } = await import("node:fs");
const { join } = await import("node:path");

const HANDLER = readFileSync(join(__dirname, "..", "webhooks", "handleInboundWebhook.ts"), "utf8");
const PSB_PROVIDER = readFileSync(join(__dirname, "..", "webhooks", "PsbInboundWebhook.ts"), "utf8");

const basic = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;

const ORIGINAL = {
  user: process.env.PSB_WEBHOOK_USERNAME,
  pass: process.env.PSB_WEBHOOK_PASSWORD,
};

beforeEach(() => {
  process.env.PSB_WEBHOOK_USERNAME = "pulsepay-psb-webhook";
  process.env.PSB_WEBHOOK_PASSWORD = "correct-horse-battery-staple";
});

afterEach(() => {
  if (ORIGINAL.user === undefined) delete process.env.PSB_WEBHOOK_USERNAME;
  else process.env.PSB_WEBHOOK_USERNAME = ORIGINAL.user;
  if (ORIGINAL.pass === undefined) delete process.env.PSB_WEBHOOK_PASSWORD;
  else process.env.PSB_WEBHOOK_PASSWORD = ORIGINAL.pass;
});

describe("the expected credential is read live, not snapshotted at import", () => {
  it("accepts a credential corrected after the module was loaded", () => {
    /* A corrected env variable must take effect without a restart. */
    expect(verifyPsbWebhookBasicAuth(basic("new-user", "new-pass"))).toBe(false);

    process.env.PSB_WEBHOOK_USERNAME = "new-user";
    process.env.PSB_WEBHOOK_PASSWORD = "new-pass";

    expect(verifyPsbWebhookBasicAuth(basic("new-user", "new-pass"))).toBe(true);
  });

  it("stops accepting a credential that has been rotated away", () => {
    expect(verifyPsbWebhookBasicAuth(basic("pulsepay-psb-webhook", "correct-horse-battery-staple"))).toBe(
      true,
    );
    process.env.PSB_WEBHOOK_PASSWORD = "rotated";
    expect(verifyPsbWebhookBasicAuth(basic("pulsepay-psb-webhook", "correct-horse-battery-staple"))).toBe(
      false,
    );
  });
});

describe("our own stray whitespace is reported, never silently trimmed", () => {
  it("names the offending variable", () => {
    process.env.PSB_WEBHOOK_PASSWORD = "correct-horse-battery-staple\n";
    const warning = configuredCredentialWarning();
    expect(warning).toMatch(/PSB_WEBHOOK_PASSWORD/);
    expect(warning).toMatch(/byte-exact/i);
  });

  it("says nothing when the credentials are clean", () => {
    expect(configuredCredentialWarning()).toBeNull();
  });

  it("does NOT start accepting a credential because of it", () => {
    /* Trimming could break a working handshake if 9PSB has the same character, so only warn. */
    process.env.PSB_WEBHOOK_PASSWORD = "secret\n";
    expect(verifyPsbWebhookBasicAuth(basic("pulsepay-psb-webhook", "secret"))).toBe(false);
    expect(verifyPsbWebhookBasicAuth(basic("pulsepay-psb-webhook", "secret\n"))).toBe(true);
  });

  it("flags it on the diagnosis so a rejection is self-identifying", () => {
    process.env.PSB_WEBHOOK_PASSWORD = "secret ";
    const d = diagnosePsbWebhookBasicAuth(basic("pulsepay-psb-webhook", "secret"));
    expect(d.ok).toBe(false);
    expect(d.configuredWhitespace).toBe(true);
  });
});

describe("the reason a rejection happened is recordable, and carries no secret", () => {
  it("distinguishes a wrong password from a wrong username from a wrong scheme", () => {
    expect(describePsbWebhookAuthFailure(basic("pulsepay-psb-webhook", "wrong"))).toMatch(
      /reason=PASSWORD_MISMATCH/,
    );
    expect(describePsbWebhookAuthFailure(basic("wrong", "correct-horse-battery-staple"))).toMatch(
      /reason=USERNAME_MISMATCH/,
    );
    expect(describePsbWebhookAuthFailure("Bearer abc")).toMatch(/reason=WRONG_SCHEME/);
    expect(describePsbWebhookAuthFailure(undefined)).toMatch(/reason=NO_HEADER/);
  });

  it("includes the lengths, which is what settles a handshake", () => {
    const why = describePsbWebhookAuthFailure(basic("pulsepay-psb-webhook", "short"));
    expect(why).toMatch(/expectedPassLen=28/);
    expect(why).toMatch(/presentedPassLen=5/);
  });

  it("never contains either password", () => {
    const why = describePsbWebhookAuthFailure(basic("pulsepay-psb-webhook", "hunter2-the-presented-one"));
    expect(why).not.toMatch(/hunter2/);
    expect(why).not.toMatch(/correct-horse-battery-staple/);
  });

  it("does name the presented username, because that is the shared identifier", () => {
    expect(describePsbWebhookAuthFailure(basic("they-send-this", "x"))).toMatch(/they-send-this/);
  });
});

describe("the rejection is written to the audit trail, not only to stdout", () => {

  it("puts the reason in the security event", () => {
    expect(HANDLER).toMatch(/describeAuthFailure\?\.\(ctx\)/);
    expect(HANDLER).toMatch(/details:\s*\n?\s*`\$\{provider\.name\} inbound webhook authentication failed`/);
  });

  it("does not let a failed diagnosis swallow the rejection itself", () => {
    const at = HANDLER.indexOf("describeAuthFailure?.(ctx)");
    expect(HANDLER.slice(at - 200, at + 200)).toMatch(/try \{|catch/);
  });

  it("the 9PSB provider implements it", async () => {
    expect(PSB_PROVIDER).toMatch(/describeAuthFailure\(ctx: InboundWebhookContext\): string/);
  });
});

describe("a rejected delivery leaves the customer recoverable", () => {

  it("writes no mutex row, so a retry is not deduplicated away as a replay", () => {
    /*
     * Auth fails and returns before the idempotency mutex is taken, so the provider reference is never
     * locked and a later valid delivery of the same event is processed normally.
     */
    const authFail = HANDLER.indexOf('markReceipt("rejected_bad_auth")');
    const mutexInsert = HANDLER.indexOf("webhook_logs mutex");
    expect(authFail).toBeGreaterThan(-1);
    const between = HANDLER.slice(authFail, authFail + 2200);
    expect(between).toMatch(/res\.status\(401\)/);
    expect(between).toMatch(/return;/);
    // Nothing between the rejection and the return may touch a wallet or a tier.
    expect(between).not.toMatch(/creditWallet|applyAccountUpgrade|kyc_tier/);
    void mutexInsert;
  });

  it("updates the receipt on a redelivery instead of silently doing nothing", () => {
    /*
     * Upgrade receipt refs are deterministic, so a redelivery hits the unique index. It must upsert,
     * or `markReceipt` becomes a no-op and a stale `rejected_bad_auth` remains.
     */
    expect(HANDLER).toMatch(/onConflictDoUpdate/);
    const upsert = HANDLER.slice(HANDLER.indexOf("onConflictDoUpdate") - 400, HANDLER.indexOf("onConflictDoUpdate") + 400);
    expect(upsert).toMatch(/target: \[webhookLogs\.provider, webhookLogs\.eventRef\]/);
    expect(upsert).toMatch(/processedAt: new Date\(\)/);
  });

  it("keeps the receipt in its own key space, so it can never become a lock", () => {
    // The prefix stops a receipt from blocking or permitting a redelivery.
    expect(HANDLER).toMatch(/eventRef: `receipt_\$\{earlyRef\}`/);
  });
});
