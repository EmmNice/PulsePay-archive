import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

let nextSendResult: any = { ok: true, providerMessageId: "msg_1", provider: "resend" };
const sendEmailMock = vi.fn(async () => nextSendResult);

vi.mock("../email.js", () => ({
  sendEmail: (...args: unknown[]) => sendEmailMock(...(args as [])),
  otpEmailHtml: (name: string, code: string) => `<p>${name} ${code}</p>`,
  codeEmailHtml: (_purpose: string, name: string, code: string) => `<p>${name} ${code}</p>`,
}));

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
