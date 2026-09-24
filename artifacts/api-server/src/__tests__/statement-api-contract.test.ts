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

  it("still ignores a body email, which is why it must not be required", () => {
    expect(handler).toContain("const destination = user?.email");
    expect(handler).not.toMatch(/to:\s*(req\.body\.email|email)\b/);
  });

  it("accepts a body email from older clients without failing them", () => {
    expect(handler).toContain("const { startDate, endDate, month, year } = req.body ?? {}");
  });

  it("delegates the whole period question to the shared resolver", () => {
    expect(handler).toContain("resolveStatementPeriod({ startDate, endDate, month, year })");
    expect(handler).toContain("if (!period.ok)");
    expect(handler).toContain("code: period.code");
  });

  it("no longer parses the month inline, in any timezone", () => {
    expect(handler).not.toContain("new Date(y, m - 1, 1");
    expect(handler).not.toContain("new Date(y, m, 0, 23, 59, 59");
    expect(handler).not.toContain("m < 1 || m > 12");
    expect(handler).not.toContain("lagosMonthRange(y, m)");
  });

  it("sends what the web client actually sends", () => {
    const client = fs.readFileSync(path.join(WEB, "pages/Transactions.tsx"), "utf8");
    const at = client.indexOf('apiRequest("POST", "/api/transactions/statement"');
    expect(at).toBeGreaterThan(-1);
    const call = client.slice(at, at + 240);
    expect(call).toMatch(/\bstartDate\b/);
    expect(call).toMatch(/\bendDate\b/);
    expect(call).not.toMatch(/\bmonth\b/);
    expect(call).not.toMatch(/\bemail:/);
  });

  it("and the mobile client sends the same shape", () => {
    const mobile = fs.readFileSync(
      path.resolve(__dirname, "../../../pulsepay-mobile/app/transactions.tsx"),
      "utf8",
    );
    const at = mobile.indexOf("/api/transactions/statement");
    expect(at).toBeGreaterThan(-1);
    const call = mobile.slice(at, at + 240);
    expect(call).toMatch(/\bstartDate\b/);
    expect(call).toMatch(/\bendDate\b/);
    expect(call).not.toMatch(/\bmonth\b/);
  });

  it("both clients validate with the server's own module, not their own copy", () => {
    for (const file of [
      path.join(WEB, "pages/Transactions.tsx"),
      path.resolve(__dirname, "../../../pulsepay-mobile/app/transactions.tsx"),
    ]) {
      const src = fs.readFileSync(file, "utf8");
      expect(src).toContain("@workspace/statement-period");
      expect(src).toContain("resolveStatementPeriod");
    }
  });
});

describe("the download route shares the email route's period rules", () => {
  const pdfHandler = (() => {
    const at = routes.indexOf('app.get("/api/transactions/statement.pdf"');
    expect(at).toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("\n  });", at));
  })();

  it("uses the same resolver rather than its own parser", () => {
    expect(pdfHandler).toContain("resolveStatementPeriod({");
    expect(pdfHandler).not.toContain("const parseDate =");
    expect(pdfHandler).not.toContain("spanDays > 800");
    expect(pdfHandler).not.toContain("startDate must be before endDate");
  });

  it("defaults to the last full calendar month in Lagos, not the server's month", () => {
    expect(pdfHandler).toContain("lagosMonthRange(");
    expect(pdfHandler).not.toContain("new Date(now.getFullYear(), now.getMonth() - 1, 1");
  });

  it("names the file with the same helper as the email route", () => {
    expect(pdfHandler).toContain("statementFilename(from, to)");
  });
});

describe("the response reports what actually happened", () => {
  it("refuses when the provider cannot carry an attachment", () => {
    expect(handler).toContain("emailAttachmentsSupported()");
    expect(handler).toContain('code: "STATEMENT_EMAIL_UNAVAILABLE"');
  });

  it("reports a failed send instead of claiming success", () => {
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
    expect(captured.attachments[0].content).toBe(pdf.toString("base64"));
    expect(Buffer.from(captured.attachments[0].content, "base64").equals(pdf)).toBe(true);
  });

  it("survives a PDF with bytes that are not valid UTF-8", async () => {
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

describe("the covering email says what is attached, and not what is in it", () => {
  const render = async () => {
    const { statementDeliveryEmailHtml } = await import("../email.js");
    return statementDeliveryEmailHtml({
      customerName: "Ada Okafor",
      periodLabel: "15 Mar 2026 – 20 Aug 2026",
      accountNumber: "9098115792",
    });
  };

  it("names the customer, the period and the account", async () => {
    const html = await render();
    expect(html).toContain("Hi Ada Okafor,");
    expect(html).toContain("15 Mar 2026 – 20 Aug 2026");
    expect(html).toContain("9098115792");
  });

  it("reprints none of the statement's figures", async () => {
    const html = await render();
    for (const label of [
      "Opening balance",
      "Closing balance",
      "Total money in",
      "Total money out",
      "Transactions",
    ]) {
      expect(html).not.toContain(label);
    }
    expect(html).not.toContain("&#8358;");
  });

  it("does not carry the verification reference or the verify link", async () => {
    const html = await render();
    expect(html).not.toContain("VERIFICATION REFERENCE");
    expect(html).not.toContain("verify-statement");
  });

  it("cannot be handed the figures even by mistake", async () => {
    const email = read("email.ts");
    const at = email.indexOf("export function statementDeliveryEmailHtml(opts: {");
    expect(at).toBeGreaterThan(-1);
    const signature = email.slice(at, email.indexOf("}): string {", at));
    expect(signature).toContain("customerName");
    expect(signature).toContain("periodLabel");
    expect(signature).toContain("accountNumber");
    expect(signature).not.toContain("openingBalance");
    expect(signature).not.toContain("closingBalance");
    expect(signature).not.toContain("totalIn");
    expect(signature).not.toContain("totalOut");
    expect(signature).not.toContain("verificationReference");
  });

  it("signs off as PulsePay NG, not the long registered form", async () => {
    const html = await render();
    expect(html).toContain("PulsePay NG");
    expect(html).not.toContain("Financial Technology Limited");
    expect(html).toContain("RC: 9753253");
  });

  it("is prose, with no data panel of any kind", async () => {
    const html = await render();
    for (const forbidden of ["Opening balance", "Closing balance", "Total in", "Total out"]) {
      expect(html, `the covering email reprints "${forbidden}"`).not.toContain(forbidden);
    }
    expect(html, "an amount panel means the statement is being reprinted").not.toContain(
      "AMOUNT",
    );
    const body = html.slice(html.indexOf("Your statement is attached"), html.indexOf("#F9FAFB"));
    expect(body, "the body grew a data table").not.toContain("<table");
  });
});

describe("the document and the verify endpoint name the same issuer", () => {
  it("the verify response reads the issuer from ISSUER rather than a copy", () => {
    const at = routes.indexOf('app.get("/api/statements/verify');
    const verify = at > -1 ? routes.slice(at, routes.indexOf("\n  });", at)) : routes;
    expect(verify).toContain("ISSUER.fullName");
    expect(verify).not.toContain('"PulsePay Financial Technology Limited"');
  });

  it("no source file still hardcodes the old registered name", () => {
    for (const rel of ["email.ts", "statements.ts", "statement-format.ts", "routes/routes.ts"]) {
      expect(read(rel)).not.toContain("PulsePay Financial Technology Limited");
    }
  });
});
