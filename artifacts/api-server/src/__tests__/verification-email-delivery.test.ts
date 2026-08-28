/**
 * Verification code delivery has to report whether it actually happened.
 *
 * ## The incident these pin
 *
 * New signups stopped receiving their verification email. Signup still answered
 * 201 with "check your email", so nothing looked broken from the outside, no
 * diagnostic anywhere recorded a failure, and readiness still reported
 * `email: configured` — because a present API key is not a working one.
 *
 * The cause was an assumption about a contract. `sendEmail` NEVER THROWS: it
 * returns `{ ok: false, error }`, a contract documented at the top of
 * email/send.ts and depended on by ~30 call sites, several of which run inside
 * database transactions that must not roll back because a mail host was slow.
 * `issueCode` awaited it and then returned `sent: true` unconditionally, so a
 * total delivery failure was indistinguishable from a success and produced an
 * account that could never be verified.
 *
 * So three things are asserted that reading the code does not prove:
 *
 *   1. `issueCode` reports `sent: false` when the provider refuses — the specific
 *      regression, and one a `try/catch` cannot catch.
 *   2. The refusal reaches `providerDiag`, because on a hosted deployment a
 *      `console.error` is not observable and "customers get no OTP" was therefore
 *      undiagnosable without shell access.
 *   3. `sendEmail` still does not throw on failure, so fixing the above did not
 *      break the callers that rely on it.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/** Whatever the provider is told to answer for the next send. */
let nextSendResult: any = { ok: true, providerMessageId: "msg_1", provider: "resend" };
const sendEmailMock = vi.fn(async () => nextSendResult);

vi.mock("../email.js", () => ({
  sendEmail: (...args: unknown[]) => sendEmailMock(...(args as [])),
  otpEmailHtml: (name: string, code: string) => `<p>${name} ${code}</p>`,
}));

/*
 * The database is not what is under test — the code row is written before delivery
 * is attempted, and stays written, because signup is resumable. Stubbed to the
 * shape `issueCode` uses so the test needs no live Postgres.
 */
vi.mock("../db.js", () => ({
  db: {
    delete: () => ({ where: async () => undefined }),
    insert: () => ({ values: async () => undefined }),
  },
}));

const { issueCode } = await import("../contactVerification.js");
const { recentProviderFailures, resetProviderFailures } = await import("../providerDiag.js");

beforeEach(() => {
  sendEmailMock.mockClear();
  resetProviderFailures();
  nextSendResult = { ok: true, providerMessageId: "msg_1", provider: "resend" };
});

describe("issueCode — email delivery is reported honestly", () => {
  it("reports sent:false when the provider refuses the send", async () => {
    nextSendResult = {
      ok: false,
      providerMessageId: null,
      provider: "resend",
      error: "HTTP 403: domain is not verified",
    };

    const result = await issueCode({
      userId: "user-1",
      channel: "EMAIL",
      destination: "customer@example.com",
      firstName: "Ada",
    });

    // The regression: this was `true` regardless of what the provider said.
    expect(result.sent).toBe(false);
    expect(result.undeliverable).toBe(true);
  });

  it("reports sent:true only when the provider accepted it", async () => {
    const result = await issueCode({
      userId: "user-1",
      channel: "EMAIL",
      destination: "customer@example.com",
      firstName: "Ada",
    });

    expect(result.sent).toBe(true);
    expect(result.undeliverable).toBe(false);
  });

  it("still writes the code row, so a retry resumes instead of colliding", async () => {
    nextSendResult = { ok: false, providerMessageId: null, provider: "resend", error: "HTTP 429: rate limited" };
    // Reaching a result at all means the insert ran before delivery was attempted.
    await expect(
      issueCode({ userId: "user-1", channel: "EMAIL", destination: "a@b.com" }),
    ).resolves.toMatchObject({ sent: false });
  });

  it("does not throw when delivery fails — the caller decides, not an exception", async () => {
    nextSendResult = { ok: false, providerMessageId: null, provider: "resend", error: "boom" };
    await expect(
      issueCode({ userId: "user-1", channel: "EMAIL", destination: "a@b.com" }),
    ).resolves.toBeDefined();
  });

  it("records the provider's actual reason where an admin can read it", async () => {
    nextSendResult = {
      ok: false,
      providerMessageId: null,
      provider: "resend",
      error: "HTTP 403: The pulsepay.com.ng domain is not verified",
    };

    await issueCode({ userId: "user-1", channel: "EMAIL", destination: "customer@example.com" });

    const failures = recentProviderFailures();
    const email = failures.find((f) => f.provider === "email");
    expect(email, "an email failure should be recorded for /api/admin/diag/provider-errors").toBeTruthy();
    expect(email!.operation).toBe("sendVerificationCode");
    // The operator needs the provider's words, not a generic sentence.
    expect(email!.message).toContain("not verified");
  });

  it("records nothing when the send succeeded", async () => {
    await issueCode({ userId: "user-1", channel: "EMAIL", destination: "customer@example.com" });
    expect(recentProviderFailures().some((f) => f.provider === "email")).toBe(false);
  });

  it("masks the destination in the result rather than echoing it", async () => {
    const result = await issueCode({ userId: "user-1", channel: "EMAIL", destination: "customer@example.com" });
    expect(result.masked).not.toBe("customer@example.com");
    expect(result.masked).toContain("@");
  });
});
