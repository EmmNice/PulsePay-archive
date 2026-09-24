import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveDelivery, sandboxSubject } from "../delivery.js";
import {
  emailConfig,
  DEFAULT_TRANSACTIONAL_FROM,
  DEFAULT_SUPPORT_ADDRESS,
} from "../config.js";
import { sendEmail } from "../send.js";

const SAVED = { ...process.env };

function sentBody(fetchMock: any): any {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

function okFetch() {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ id: "msg_1" }),
    text: async () => "",
  })) as any;
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("EMAIL_") || key === "SUPPORT_EMAIL") delete process.env[key];
  }
  process.env.RESEND_API_KEY = "re_test_key";
  expect(emailConfig.deliveryMode).toBe("test");
});

afterEach(() => {
  process.env = { ...SAVED };
  vi.restoreAllMocks();
});

describe("transactional sender identity", () => {
  it("sends from no-reply with NO reply address at all", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    await sendEmail({ to: "customer@example.com", subject: "Debit Alert", html: "<p>x</p>" });

    const body = sentBody(fetchMock);
    expect(body.from).toBe(DEFAULT_TRANSACTIONAL_FROM);
    expect(body.from).toContain("no-reply@");
    expect(body.reply_to, "automated mail must not steer replies into support").toBeUndefined();
  });

  it("never puts the support address in the Reply-To of system mail", async () => {
    process.env.SUPPORT_EMAIL = "care@pulsepay.com.ng";
    process.env.EMAIL_REPLY_TO = "help@pulsepay.com.ng";
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    await sendEmail({ to: "c@example.com", subject: "Vault withdrawal", html: "<p>x</p>" });

    const body = sentBody(fetchMock);
    expect(body.reply_to).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("care@pulsepay.com.ng");
    expect(JSON.stringify(body)).not.toContain("help@pulsepay.com.ng");
  });

  it("still honours a Reply-To the caller sets explicitly", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    await sendEmail({
      to: "c@example.com",
      subject: "Re: your case",
      html: "<p>x</p>",
      replyTo: "support@pulsepay.com.ng",
    });

    expect(sentBody(fetchMock).reply_to).toBe("support@pulsepay.com.ng");
  });

  it("does NOT fall back to EMAIL_FROM for system mail", async () => {
    process.env.EMAIL_FROM = "PulsePay <info@pulsepay.com.ng>";
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    await sendEmail({ to: "customer@example.com", subject: "KYC Approved", html: "<p>x</p>" });

    const body = sentBody(fetchMock);
    expect(body.from).not.toContain("info@");
    expect(body.from).toContain("no-reply@");
  });

  it("lets a caller keep the administrative identity by passing `from`", async () => {
    process.env.EMAIL_FROM = "PulsePay Support <hello@pulsepay.com.ng>";
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    await sendEmail({
      to: "customer@example.com",
      subject: "Re: [PP-123] your case",
      html: "<p>x</p>",
      from: emailConfig.from,
      replyTo: "support@pulsepay.com.ng",
    });

    const body = sentBody(fetchMock);
    expect(body.from).toBe("PulsePay Support <hello@pulsepay.com.ng>");
    expect(body.reply_to).toBe("support@pulsepay.com.ng");
  });

  it("honours EMAIL_FROM_TRANSACTIONAL for the sender", async () => {
    process.env.EMAIL_FROM_TRANSACTIONAL = "PulsePay <notifications@pulsepay.com.ng>";
    process.env.EMAIL_REPLY_TO = "help@pulsepay.com.ng";
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    await sendEmail({ to: "c@example.com", subject: "s", html: "<p>x</p>" });

    const body = sentBody(fetchMock);
    expect(body.from).toBe("PulsePay <notifications@pulsepay.com.ng>");
    expect(body.reply_to).toBeUndefined();
  });

  it("steers replies to SUPPORT_EMAIL when EMAIL_REPLY_TO is unset", () => {
    process.env.SUPPORT_EMAIL = "care@pulsepay.com.ng";
    expect(emailConfig.transactionalReplyTo).toBe("care@pulsepay.com.ng");
  });

  it("always resolves a reply address, so a no-reply message is never a dead end", () => {
    expect(emailConfig.transactionalReplyTo).toBeTruthy();
    expect(emailConfig.transactionalReplyTo).toContain("@");
  });
});

describe("delivery mode resolution", () => {
  it("treats staging as sandbox even though NODE_ENV says production", () => {
    process.env.NODE_ENV = "production";
    process.env.EMAIL_DELIVERY_MODE = "sandbox";
    expect(emailConfig.deliveryMode).toBe("sandbox");
  });

  it("is live in production with no override", () => {
    process.env.NODE_ENV = "production";
    expect(emailConfig.deliveryMode).toBe("live");
  });

  it("defaults an unrecognised environment to sandbox, not live", () => {
    process.env.NODE_ENV = "staging";
    expect(emailConfig.deliveryMode).toBe("sandbox");
  });

  it("ignores an unrecognised EMAIL_DELIVERY_MODE rather than trusting it", () => {
    process.env.NODE_ENV = "development";
    process.env.EMAIL_DELIVERY_MODE = "yolo";
    expect(emailConfig.deliveryMode).toBe("sandbox");
  });
});

describe("resolveDelivery", () => {
  it("sends as addressed in live mode", () => {
    expect(resolveDelivery({ mode: "live", to: "real@customer.com" })).toEqual({
      action: "send",
      to: "real@customer.com",
    });
  });

  it("blocks in sandbox mode when no sink is configured", () => {
    const decision = resolveDelivery({ mode: "sandbox", to: "real@customer.com" });
    expect(decision.action).toBe("block");
  });

  it("redirects to the sink in sandbox mode", () => {
    expect(
      resolveDelivery({
        mode: "sandbox",
        to: "real@customer.com",
        sandboxRecipient: "dev@pulsepay.com.ng",
      }),
    ).toEqual({ action: "redirect", to: "dev@pulsepay.com.ng", originalTo: "real@customer.com" });
  });

  it("does not relabel a message already addressed to the sink", () => {
    expect(
      resolveDelivery({
        mode: "sandbox",
        to: "Dev@PulsePay.com.ng",
        sandboxRecipient: "dev@pulsepay.com.ng",
      }),
    ).toEqual({ action: "send", to: "Dev@PulsePay.com.ng" });
  });

  it("blocks an empty recipient in every mode", () => {
    for (const mode of ["live", "sandbox", "test"] as const) {
      expect(resolveDelivery({ mode, to: "   " }).action).toBe("block");
    }
  });

  it("names the intended recipient in a redirected subject", () => {
    expect(sandboxSubject("Debit Alert", "real@customer.com")).toBe(
      "[sandbox → real@customer.com] Debit Alert",
    );
  });
});

describe("sendEmail honours the guard", () => {
  it("does not reach the provider when the sandbox blocks", async () => {
    process.env.EMAIL_DELIVERY_MODE = "sandbox";
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendEmail({ to: "real@customer.com", subject: "s", html: "<p>x</p>" });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe("sandbox_blocked");
  });

  it("still reports an empty recipient as no_recipient, not as a sandbox block", async () => {
    process.env.EMAIL_DELIVERY_MODE = "sandbox";
    vi.stubGlobal("fetch", okFetch());

    const result = await sendEmail({ to: "", subject: "s", html: "<p>x</p>" });
    expect(result.skipped).toBe("no_recipient");
  });

  it("rewrites recipient and subject when redirecting, keeping the body intact", async () => {
    process.env.EMAIL_DELIVERY_MODE = "sandbox";
    process.env.EMAIL_SANDBOX_RECIPIENT = "dev@pulsepay.com.ng";
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);

    await sendEmail({
      to: "real@customer.com",
      subject: "Debit Alert",
      html: "<p>you spent money</p>",
    });

    const body = sentBody(fetchMock);
    expect(body.to).toEqual(["dev@pulsepay.com.ng"]);
    expect(body.subject).toBe("[sandbox → real@customer.com] Debit Alert");
    expect(body.html).toBe("<p>you spent money</p>");
  });

  it("never throws when the guard blocks, preserving the contract callers rely on", async () => {
    process.env.EMAIL_DELIVERY_MODE = "sandbox";
    await expect(
      sendEmail({ to: "real@customer.com", subject: "s", html: "<p>x</p>" }),
    ).resolves.toBeDefined();
  });
});
