/**
 * WHY a 9PSB webhook auth check failed — the fact the production incident lacked.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * Every 9PSB inbound delivery in production has been rejected `rejected_bad_auth`, and because the
 * handler returned a bare boolean and the incoming Authorization header is not stored, there was no
 * way to tell a wrong password from a wrong username from a wrong auth scheme. `diagnosePsbWebhookBasicAuth`
 * fills that gap, and these tests pin the two properties that make it safe and useful:
 *
 *   1. it distinguishes every failure mode, so the next 9PSB delivery is a definitive answer; and
 *   2. it never returns the password — only its length — so surfacing the diagnosis leaks nothing.
 */
import { describe, it, expect, beforeAll } from "vitest";

const USER = "pulsepay-psb-webhook-x";
const PASS = "s3cret-pass-value-not-logged-01";

// security.ts transitively imports the db module, which throws at load without a URL.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_WEBHOOK_USERNAME = USER;
process.env.PSB_WEBHOOK_PASSWORD = PASS;

const { diagnosePsbWebhookBasicAuth, verifyPsbWebhookBasicAuth } = await import("../security.js");

const basic = (u: string, p: string) =>
  `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;

describe("diagnosePsbWebhookBasicAuth", () => {
  it("accepts the exact configured credential", () => {
    const d = diagnosePsbWebhookBasicAuth(basic(USER, PASS));
    expect(d.ok).toBe(true);
    expect(d.reason).toBe("OK");
    expect(d.usernameMatched).toBe(true);
    expect(d.passwordMatched).toBe(true);
    // The boolean wrapper agrees.
    expect(verifyPsbWebhookBasicAuth(basic(USER, PASS))).toBe(true);
  });

  it("names a wrong password precisely, and shows the username DID match", () => {
    const d = diagnosePsbWebhookBasicAuth(basic(USER, "wrong-password"));
    expect(d.ok).toBe(false);
    expect(d.reason).toBe("PASSWORD_MISMATCH");
    expect(d.usernameMatched).toBe(true);
    expect(d.passwordMatched).toBe(false);
    // The length difference is surfaced — the value is not.
    expect(d.presentedPasswordLength).toBe("wrong-password".length);
    expect(d.expectedPasswordLength).toBe(PASS.length);
  });

  it("names a wrong username, and surfaces it so it can be compared with 9PSB", () => {
    const d = diagnosePsbWebhookBasicAuth(basic("pulsepay-psb-webhook", PASS));
    expect(d.reason).toBe("USERNAME_MISMATCH");
    expect(d.usernameMatched).toBe(false);
    expect(d.passwordMatched).toBe(true);
    // The presented username IS surfaced — it is the shared identifier, not a secret — which is
    // exactly what makes "they send X (20 chars), we expect Y (22 chars)" visible at a glance.
    expect(d.presentedUsername).toBe("pulsepay-psb-webhook");
    expect(d.presentedUsernameLength).toBe(20);
    expect(d.expectedUsernameLength).toBe(USER.length);
  });

  it("distinguishes both-wrong from either-wrong", () => {
    expect(diagnosePsbWebhookBasicAuth(basic("nope", "nope")).reason).toBe(
      "USERNAME_AND_PASSWORD_MISMATCH",
    );
  });

  it("distinguishes a wrong SCHEME from a wrong credential", () => {
    // A Bearer token, or any non-Basic scheme, is a different problem from a bad password —
    // it means 9PSB is not sending HTTP Basic at all, which no password rotation would fix.
    const d = diagnosePsbWebhookBasicAuth(`Bearer ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`);
    expect(d.ok).toBe(false);
    expect(d.reason).toBe("WRONG_SCHEME");
    expect(d.presentedScheme).toBe("bearer");
    // Nothing from the body is parsed on a wrong scheme, so no username is claimed.
    expect(d.presentedUsername).toBeUndefined();
  });

  it("reports a missing header and a malformed base64 body distinctly", () => {
    expect(diagnosePsbWebhookBasicAuth(undefined).reason).toBe("NO_HEADER");
    expect(diagnosePsbWebhookBasicAuth("Basic ").reason).toBe("NO_COLON");
  });

  it("NEVER returns the password value under any outcome", () => {
    for (const header of [
      basic(USER, PASS),
      basic(USER, "wrong"),
      basic("wrong", PASS),
      `Bearer ${PASS}`,
      "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64"),
    ]) {
      const d = diagnosePsbWebhookBasicAuth(header);
      expect(JSON.stringify(d)).not.toContain(PASS);
    }
  });
});
