/**
 * The statement request API, and the attachment that carries the document.
 *
 * ## The bug
 *
 * `POST /api/transactions/statement` validated
 *
 *     if (!email || !month || !year) return res.status(400).json({ message: "email, month, year required" });
 *
 * while the code twenty lines below it deliberately IGNORED the body's `email` and
 * delivered to the address registered on the account — because passing the body
 * value to `sendEmail` had been an account-data exfiltration path: a stolen session
 * could have a full statement, balances and counterparties and account number,
 * delivered anywhere.
 *
 * So the route demanded a field it refuses to honour. The web client correctly stops
 * sending it, and every request therefore failed with a validation error naming a
 * field the server would have thrown away. The feature was unusable.
 *
 * These tests pin the contract from both sides: what the client sends, what the
 * server requires, and that the two agree.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const WEB = path.resolve(__dirname, "../../../pulsepay-web/src");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = read("routes/routes.ts");

/** The POST /api/transactions/statement handler. */
const handler = (() => {
  const at = routes.indexOf('app.post("/api/transactions/statement"');
  expect(at).toBeGreaterThan(-1);
  return routes.slice(at, routes.indexOf("\n  });", at));
})();

describe("the request contract matches what the client sends", () => {
  it("no longer requires the email field", () => {
    expect(handler).not.toContain("!email || !month || !year");
    expect(handler).not.toContain('"email, month, year required"');
  });

  it("requires only the period", () => {
    expect(handler).toContain('code: "PERIOD_REQUIRED"');
    expect(handler).toContain("month === undefined");
    expect(handler).toContain("year === undefined");
  });

  it("still ignores a body email, which is why it must not be required", () => {
    // The delivery address comes from the account, never from the request.
    expect(handler).toContain("const destination = user?.email");
    expect(handler).not.toMatch(/to:\s*(req\.body\.email|email)\b/);
  });

  it("accepts a body email from older clients without failing them", () => {
    // Destructuring only month and year means a stray `email` is simply unused.
    expect(handler).toContain("const { month, year } = req.body ?? {}");
  });

  it("sends what the web client actually sends", () => {
    const client = fs.readFileSync(path.join(WEB, "pages/Transactions.tsx"), "utf8");
    const call = client.slice(
      client.indexOf('apiRequest("POST", "/api/transactions/statement"'),
      client.indexOf('apiRequest("POST", "/api/transactions/statement"') + 240,
    );
    expect(call).toContain("month:");
    expect(call).toContain("year:");
    // The field the server used to demand and the client rightly omits.
    expect(call).not.toMatch(/\bemail:/);
  });

  it("rejects a month outside 1–12 with a code the client can branch on", () => {
    expect(handler).toContain('code: "INVALID_MONTH"');
    expect(handler).toContain("m < 1 || m > 12");
  });

  it("refuses a year in the future, which can only be a mistake", () => {
    expect(handler).toContain('code: "INVALID_YEAR"');
    expect(handler).toContain("new Date().getFullYear()");
  });
});

describe("the period is a Lagos month", () => {
  it("does not build the range in the server's timezone", () => {
    // `new Date(y, m - 1, 1)` is midnight wherever the container runs. Railway runs
    // UTC, so an August statement covered 01 Aug 01:00 → 01 Sept 00:59 Lagos.
    expect(handler).not.toContain("new Date(y, m - 1, 1");
    expect(handler).not.toContain("new Date(y, m, 0, 23, 59, 59");
    expect(handler).toContain("lagosMonthRange(y, m)");
  });
});

describe("the response reports what actually happened", () => {
  it("refuses when the provider cannot carry an attachment", () => {
    // sendEmail drops attachments and sends anyway — right for alert call sites,
    // wrong when the attachment IS the deliverable.
    expect(handler).toContain("emailAttachmentsSupported()");
    expect(handler).toContain('code: "STATEMENT_EMAIL_UNAVAILABLE"');
  });

  it("reports a failed send instead of claiming success", () => {
    // sendEmail never throws, so `{ ok: true }` used to be returned whether or not
    // anything was sent.
    expect(handler).toContain("if (!sent?.ok)");
    expect(handler).toContain('code: "STATEMENT_NOT_SENT"');
  });

  it("returns the filename, size and verification reference", () => {
    expect(handler).toContain("filename,");
    expect(handler).toContain("bytes: pdf.length");
    expect(handler).toContain("verificationReference");
  });

  it("attaches the PDF with an explicit content type", () => {
    expect(handler).toContain('contentType: "application/pdf"');
  });

  it("uses the covering-note template, not a second copy of the statement", () => {
    expect(handler).toContain("statementDeliveryEmailHtml({");
    expect(handler).not.toContain("accountStatementEmailHtml({");
  });
});

describe("Resend carries the PDF as base64", () => {
  const ORIGINAL = { ...process.env };
  let captured: any = null;

  beforeEach(() => {
    captured = null;
    process.env.EMAIL_PROVIDER = "resend";
    process.env.RESEND_API_KEY = "re_test_key_not_real";
    process.env.EMAIL_FROM = "PulsePay <no-reply@pulsepay.com.ng>";
    vi.stubGlobal("fetch", async (_url: string, init: any) => {
      captured = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "msg_123" }),
        text: async () => "",
      } as any;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...ORIGINAL };
  });

  it("base64-encodes the buffer and names the file", async () => {
    vi.resetModules();
    const { sendEmail } = await import("../email/send.js");
    const pdf = Buffer.from("%PDF-1.3 pretend statement bytes");

    const result = await sendEmail({
      to: "customer@example.com",
      subject: "PulsePay Statement of Account — August 2026",
      html: "<p>attached</p>",
      attachments: [{ filename: "PulsePay-Statement-2026-08.pdf", content: pdf, contentType: "application/pdf" }],
    });

    expect(result.ok).toBe(true);
    expect(captured).toBeTruthy();
    expect(captured.attachments).toHaveLength(1);
    expect(captured.attachments[0].filename).toBe("PulsePay-Statement-2026-08.pdf");
    expect(captured.attachments[0].content_type).toBe("application/pdf");
    // The payload is base64 of the buffer, not the raw bytes or a JSON array.
    expect(captured.attachments[0].content).toBe(pdf.toString("base64"));
    expect(Buffer.from(captured.attachments[0].content, "base64").equals(pdf)).toBe(true);
  });

  it("survives a PDF with bytes that are not valid UTF-8", async () => {
    // A real PDF has arbitrary binary in it. Anything that round-tripped through a
    // string would corrupt it, and the customer would get an unopenable file.
    vi.resetModules();
    const { sendEmail } = await import("../email/send.js");
    const binary = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    await sendEmail({
      to: "c@example.com",
      subject: "s",
      html: "<p>x</p>",
      attachments: [{ filename: "a.pdf", content: binary }],
    });
    expect(Buffer.from(captured.attachments[0].content, "base64").equals(binary)).toBe(true);
  });

  it("declares that it can carry attachments, so the route does not refuse", async () => {
    vi.resetModules();
    const { emailAttachmentsSupported } = await import("../email/send.js");
    expect(emailAttachmentsSupported()).toBe(true);
  });
});
