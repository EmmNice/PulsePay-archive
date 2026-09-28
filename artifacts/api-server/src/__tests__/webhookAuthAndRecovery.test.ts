// The incident: valid 9PSB upgrade notifications refused at the door, and the trail that could not
// explain why.
//
// ## What actually happened
//
// Seventeen deliveries were recorded `rejected_bad_auth` between 13 Aug and 16 Sep, including a real
// Tier 2 approval on 15 Sep. The credentials WERE configured — an unset credential answers 503 before
// any row is written — so it was a byte-level MISMATCH, not an absence. No code fixed it; the rejections
// simply stopped after 16 Sep, which is what an environment-variable correction plus a redeploy looks
// like.
//
// Three faults made that hard to see, and each has a test here:
//
//   1. the expected credential was snapshotted at module load, so correcting the variable did nothing
//      until the process restarted — and an operator watching the next delivery still fail had no way to
//      know that;
//   2. the REASON for a rejection existed only as a stdout line, so the database kept the fact and lost
//      the cause, and by the time anyone looked the logs had rotated;
//   3. the receipt row could never be updated again, so a stale `rejected_bad_auth` outlived the broken
//      credential by two weeks and read as though the retry had failed too.
//
// The comparison itself is deliberately NOT relaxed. Trimming the expected value would change what
// matches, and if the provider is configured with the same stray character then trimming breaks a
// working handshake instead of fixing a broken one.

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
    /*
     * The trap that made the incident hard to end. The expected values were module-level constants, so
     * a corrected variable did nothing until a restart — and nothing said so.
     */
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
    /*
     * The tempting "fix" that would have been a bug. If 9PSB are configured with the same trailing
     * character, trimming our side breaks a working handshake. The operator is told and decides.
     */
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
    // The database kept "authentication failed" and lost the cause. Seventeen times.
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
     * The property that makes recovery possible at all. Authentication fails at step 2 and returns
     * immediately; the idempotency mutex is step 3. So the provider's own reference is never locked, and
     * a later legitimate delivery of the same event claims it normally — which is exactly what happened
     * on 28 Sep.
     */
    const authFail = HANDLER.indexOf('markReceipt("rejected_bad_auth")');
    const mutexInsert = HANDLER.indexOf("webhook_logs mutex");
    expect(authFail).toBeGreaterThan(-1);
    const between = HANDLER.slice(authFail, authFail + 2200);
    expect(between).toMatch(/res\.status\(401\)/);
    expect(between).toMatch(/return;/);
    // And nothing between the rejection and the return touches a wallet or a tier.
    expect(between).not.toMatch(/creditWallet|applyAccountUpgrade|kyc_tier/);
    void mutexInsert;
  });

  it("updates the receipt on a redelivery instead of silently doing nothing", () => {
    /*
     * The receipt ref is deterministic for an upgrade, so a second delivery collided on the unique
     * index. The duplicate was swallowed, the id stayed null, and `markReceipt` became a no-op for the
     * whole request — which is why a 15 Sep `rejected_bad_auth` was still the only evidence after the
     * 28 Sep delivery succeeded.
     */
    expect(HANDLER).toMatch(/onConflictDoUpdate/);
    const upsert = HANDLER.slice(HANDLER.indexOf("onConflictDoUpdate") - 400, HANDLER.indexOf("onConflictDoUpdate") + 400);
    expect(upsert).toMatch(/target: \[webhookLogs\.provider, webhookLogs\.eventRef\]/);
    expect(upsert).toMatch(/processedAt: new Date\(\)/);
  });

  it("keeps the receipt in its own key space, so it can never become a lock", () => {
    // A receipt must never be able to block or permit a redelivery. The prefix guarantees it.
    expect(HANDLER).toMatch(/eventRef: `receipt_\$\{earlyRef\}`/);
  });
});
