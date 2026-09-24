import crypto from "crypto";
import fs from "fs";
import path from "path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import { emailConfig, SUPPORTED_EMAIL_PROVIDERS, ANNOUNCED_EMAIL_PROVIDERS } from "../config.js";
import {
  activeEmailProvider,
  activeEmailProviderProblem,
  getEmailProvider,
  listEmailProviders,
} from "../registry.js";
import { ResendProvider, parseAddress, parseMessageIdList } from "../providers/ResendProvider.js";
import { stripQuotedReply } from "../quoting.js";
import { emailDeliverable, inboundEmailEnabled, sendEmail } from "../send.js";
import type { InboundEmailContext } from "../types.js";

const SECRET_RAW = "supersecretsigningkey-at-least-32-bytes";
const WEBHOOK_SECRET = `whsec_${Buffer.from(SECRET_RAW).toString("base64")}`;

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_key";
  process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;
  delete process.env.EMAIL_FROM;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

function sign(payload: string, id: string, timestamp: string, secret = WEBHOOK_SECRET): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const digest = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`).digest("base64");
  return `v1,${digest}`;
}

function inboundCtx(
  body: unknown,
  opts: { id?: string; timestamp?: string; signature?: string; rawBody?: string | null } = {},
): InboundEmailContext {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const id = opts.id ?? "msg_2abc";
  const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  return {
    headers: {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": opts.signature ?? sign(raw, id, timestamp),
    },
    body: typeof body === "string" ? JSON.parse(body) : (body as Record<string, any>),
    rawBody: opts.rawBody === null ? undefined : (opts.rawBody ?? raw),
    query: {},
  };
}

describe("EMAIL_PROVIDER selects the provider", () => {
  it("defaults to resend when the variable is absent, so an existing deployment keeps working", () => {
    delete process.env.EMAIL_PROVIDER;
    expect(emailConfig.providerName).toBe("resend");
    expect(activeEmailProvider()?.name).toBe("resend");
    expect(activeEmailProviderProblem()).toBeNull();
  });

  it("is case-insensitive and tolerates the whitespace hand-pasting produces", () => {
    process.env.EMAIL_PROVIDER = "  Resend  ";
    expect(emailConfig.providerName).toBe("resend");
    expect(activeEmailProvider()?.name).toBe("resend");
  });

  it("reads the environment on every access, so a change is observed without reimport", () => {
    expect(emailDeliverable()).toBe(true);
    delete process.env.RESEND_API_KEY;
    expect(emailDeliverable()).toBe(false);
  });

  it("treats sending and receiving as separate capabilities", () => {
    delete process.env.RESEND_WEBHOOK_SECRET;
    expect(emailDeliverable()).toBe(true);
    expect(inboundEmailEnabled()).toBe(false);
  });
});

describe("an unsupported provider fails safe", () => {
  it("refuses to resolve a provider this build has no adapter for", () => {
    process.env.EMAIL_PROVIDER = "mailgun";
    expect(activeEmailProvider()).toBeNull();
    expect(activeEmailProviderProblem()).toMatch(/not a supported email provider/i);
  });

  it("does NOT silently fall back to resend", async () => {
    process.env.EMAIL_PROVIDER = "mailgun";
    const result = await sendEmail({ to: "a@b.com", subject: "s", html: "<p>h</p>" });
    expect(result.ok).toBe(false);
    expect(result.provider).not.toBe("resend");
    expect(result.skipped).toBe("unsupported_provider");
  });

  it("explains that an announced-but-unbuilt provider has no adapter yet", () => {
    process.env.EMAIL_PROVIDER = "pulseassist";
    expect(activeEmailProvider()).toBeNull();
    const problem = activeEmailProviderProblem();
    expect(problem).toMatch(/announced but not implemented/i);
    expect(problem).toMatch(/EMAIL_PROVIDER=resend/);
  });

  it("lists pulseassist as announced but keeps it out of the supported set", () => {
    expect(ANNOUNCED_EMAIL_PROVIDERS).toContain("pulseassist");
    expect(SUPPORTED_EMAIL_PROVIDERS as readonly string[]).not.toContain("pulseassist");
    expect(listEmailProviders().map((p) => p.name)).not.toContain("pulseassist");
  });

  it("never throws on the send path, whatever the configuration", async () => {
    process.env.EMAIL_PROVIDER = "does-not-exist";
    await expect(sendEmail({ to: "a@b.com", subject: "s", html: "h" })).resolves.toBeDefined();
  });
});

describe("inbound signature verification", () => {
  const provider = new ResendProvider();
  const payload = { type: "email.received", data: { email_id: "e1", from: "a@b.com" } };

  it("accepts a correctly signed request", () => {
    expect(provider.verifyInbound(inboundCtx(payload)).valid).toBe(true);
  });

  it("rejects a tampered body", () => {
    const ctx = inboundCtx(payload);
    ctx.rawBody = JSON.stringify({ ...payload, data: { email_id: "attacker" } });
    expect(provider.verifyInbound(ctx).valid).toBe(false);
  });

  it("rejects a signature made with the wrong secret", () => {
    const raw = JSON.stringify(payload);
    const id = "msg_x";
    const ts = String(Math.floor(Date.now() / 1000));
    const wrong = sign(raw, id, ts, `whsec_${Buffer.from("a-different-secret-entirely").toString("base64")}`);
    expect(provider.verifyInbound(inboundCtx(payload, { id, timestamp: ts, signature: wrong })).valid).toBe(false);
  });

  it("fails CLOSED when no signing secret is configured", () => {
    delete process.env.RESEND_WEBHOOK_SECRET;
    const verdict = provider.verifyInbound(inboundCtx(payload));
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toBe("signing_secret_not_configured");
  });

  it("rejects a replayed request outside the timestamp tolerance", () => {
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const raw = JSON.stringify(payload);
    const ctx = inboundCtx(payload, { id: "msg_r", timestamp: old, signature: sign(raw, "msg_r", old) });
    expect(provider.verifyInbound(ctx).reason).toBe("timestamp_outside_tolerance");
  });

  it("refuses to verify when the raw body was not captured", () => {
    const verdict = provider.verifyInbound(inboundCtx(payload, { rawBody: null }));
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toBe("raw_body_unavailable");
  });

  it("rejects missing signature headers", () => {
    const ctx = inboundCtx(payload);
    delete ctx.headers["svix-signature"];
    expect(provider.verifyInbound(ctx).reason).toBe("missing_signature_headers");
  });

  it("accepts one valid signature among several, for secret rotation", () => {
    const raw = JSON.stringify(payload);
    const id = "msg_rot";
    const ts = String(Math.floor(Date.now() / 1000));
    const stale = sign(raw, id, ts, `whsec_${Buffer.from("old-rotated-out-secret").toString("base64")}`);
    const good = sign(raw, id, ts);
    const ctx = inboundCtx(payload, { id, timestamp: ts, signature: `${stale} ${good}` });
    expect(provider.verifyInbound(ctx).valid).toBe(true);
  });
});

describe("normalising an inbound email", () => {
  const provider = new ResendProvider();

  const received = {
    type: "email.received",
    created_at: "2026-02-22T23:41:12.126Z",
    data: {
      email_id: "56761188-7520-42d8-8898-ff6fc54ce618",
      from: "customer@example.com",
      to: ["support@pulsepay.com.ng"],
      cc: [],
      bcc: [],
      message_id: "<abc-123@mail.example.com>",
      subject: "Re: PulsePay — we've received your report (PP-102394)",
      attachments: [
        {
          id: "att_1",
          filename: "receipt.png",
          content_type: "image/png",
          content_disposition: "attachment",
          size: 4096,
        },
      ],
    },
  };

  it("ignores events that are not inbound email", async () => {
    const out = await provider.parseInbound(inboundCtx({ type: "email.delivered", data: {} }));
    expect(out).toBeNull();
  });

  it("produces PulsePay's shape, carrying no vendor field names", async () => {
    delete process.env.RESEND_API_KEY;
    const mail = await provider.parseInbound(inboundCtx(received));
    expect(mail).not.toBeNull();
    expect(mail!.provider).toBe("resend");
    expect(mail!.providerEventId).toBe("msg_2abc");
    expect(mail!.providerMessageId).toBe("<abc-123@mail.example.com>");
    expect(mail!.providerEmailId).toBe(received.data.email_id);
    expect(mail!.from.email).toBe("customer@example.com");
    expect(mail!.to).toEqual(["support@pulsepay.com.ng"]);
    expect(mail!.attachments[0]).toMatchObject({
      providerAttachmentId: "att_1",
      filename: "receipt.png",
      contentType: "image/png",
      sizeBytes: 4096,
    });
    expect(Object.keys(mail!)).not.toContain("email_id");
    expect(Object.keys(mail!)).not.toContain("message_id");
  });

  it("uses the provider delivery id as the idempotency key, stable across retries", async () => {
    delete process.env.RESEND_API_KEY;
    const first = await provider.parseInbound(inboundCtx(received, { id: "msg_same" }));
    const retry = await provider.parseInbound(inboundCtx(received, { id: "msg_same" }));
    expect(first!.providerEventId).toBe(retry!.providerEventId);
  });

  it("distinguishes a genuine second email from a retry", async () => {
    delete process.env.RESEND_API_KEY;
    const a = await provider.parseInbound(inboundCtx(received, { id: "msg_a" }));
    const b = await provider.parseInbound(inboundCtx(received, { id: "msg_b" }));
    expect(a!.providerEventId).not.toBe(b!.providerEventId);
  });
});

describe("address and threading header parsing", () => {
  it("splits a display name from an address and lower-cases the address", () => {
    expect(parseAddress("Ada Lovelace <Ada@Example.COM>")).toEqual({
      email: "ada@example.com",
      name: "Ada Lovelace",
    });
    expect(parseAddress('"Quoted Name" <q@e.com>').name).toBe("Quoted Name");
    expect(parseAddress("bare@e.com")).toEqual({ email: "bare@e.com", name: null });
  });

  it("extracts every Message-ID from a References chain", () => {
    expect(parseMessageIdList("<a@x> <b@x>  <c@x>")).toEqual(["<a@x>", "<b@x>", "<c@x>"]);
  });

  it("accepts an unbracketed id rather than losing the thread", () => {
    expect(parseMessageIdList("a@x")).toEqual(["a@x"]);
    expect(parseMessageIdList("")).toEqual([]);
  });
});

describe("stripping the quoted reply trail", () => {
  it("keeps only what the customer wrote above a Gmail quote", () => {
    const body = [
      "The money still has not arrived.",
      "",
      "On Wed, 12 Aug 2026 at 14:03, PulsePay Support <support@pulsepay.com.ng> wrote:",
      "> We've received your report. Your reference is PP-102394.",
    ].join("\n");
    const out = stripQuotedReply(body);
    expect(out).toBe("The money still has not arrived.");
    expect(out).not.toContain("PP-102394");
  });

  it("handles the Outlook original-message separator", () => {
    const out = stripQuotedReply("Still broken.\n\n-----Original Message-----\nFrom: PulsePay");
    expect(out).toBe("Still broken.");
  });

  it("drops a trailing quoted block that no marker introduced", () => {
    expect(stripQuotedReply("Any update?\n\n> previous mail\n> more")).toBe("Any update?");
  });

  it("returns the text whole when nothing is recognised", () => {
    const plain = "I was charged twice for the same transfer.";
    expect(stripQuotedReply(plain)).toBe(plain);
  });

  it("never returns empty when the input had content", () => {
    const onlyQuoted = "> everything here looks like a quote";
    expect(stripQuotedReply(onlyQuoted).length).toBeGreaterThan(0);
  });
});

describe("the ticket system is free of Resend-specific logic", () => {
  const supportDir = path.resolve(__dirname, "../../support");

  function supportSources(): string[] {
    return fs
      .readdirSync(supportDir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => path.join(supportDir, f));
  }

  it("has support source files to check", () => {
    expect(supportSources().length).toBeGreaterThan(5);
  });

  it("mentions no Resend symbol anywhere in the case business logic", () => {
    const offenders: string[] = [];
    for (const file of supportSources()) {
      const src = fs.readFileSync(file, "utf8");
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      if (/resend|RESEND_API_KEY|api\.resend\.com|whsec_|svix/i.test(stripped)) {
        offenders.push(path.basename(file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("routes support email through the provider-agnostic seam only", () => {
    const notify = fs.readFileSync(path.join(supportDir, "notify.ts"), "utf8");
    expect(notify).toMatch(/from "\.\.\/email"/);
    expect(notify).not.toMatch(/api\.resend\.com/);
  });

  it("keeps ticket acknowledgement and reply copy in the domain, not on the provider port", () => {
    const port = fs
      .readFileSync(path.resolve(__dirname, "../types.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(port).not.toMatch(/sendTicketAcknowledgement|sendTicketReply/);
    const notify = fs.readFileSync(path.join(supportDir, "notify.ts"), "utf8");
    expect(notify).toMatch(/notifyTicketCreated/);
  });
});

describe("vendor knowledge is confined to the adapter", () => {
  it("keeps api.resend.com out of every file except the Resend adapter", () => {
    const root = path.resolve(__dirname, "../..");
    const offenders: string[] = [];

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist") continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        if (full.includes("__tests__")) continue;
        if (full.endsWith(path.join("email", "config.ts"))) continue;
        if (full.endsWith(path.join("providers", "ResendProvider.ts"))) continue;

        const src = fs
          .readFileSync(full, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");
        if (/api\.resend\.com/.test(src)) offenders.push(path.relative(root, full));
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it("exposes the provider by name for diagnostics only", () => {
    expect(getEmailProvider("resend")).toBeDefined();
    expect(getEmailProvider("RESEND")).toBeDefined();
    expect(getEmailProvider("nope")).toBeUndefined();
  });

  it("declares its capabilities so callers degrade instead of guessing", () => {
    const caps = new ResendProvider().capabilities;
    expect(caps.outboundAttachments).toBe(true);
    expect(caps.inboundEmail).toBe(true);
    expect(caps.threadingHeaders).toBe(true);
  });
});
