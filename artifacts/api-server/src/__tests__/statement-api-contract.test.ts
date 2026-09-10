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

  it("still ignores a body email, which is why it must not be required", () => {
    // The delivery address comes from the account, never from the request.
    expect(handler).toContain("const destination = user?.email");
    expect(handler).not.toMatch(/to:\s*(req\.body\.email|email)\b/);
  });

  it("accepts a body email from older clients without failing them", () => {
    // Destructuring only the period fields means a stray `email` is simply unused.
    expect(handler).toContain("const { startDate, endDate, month, year } = req.body ?? {}");
  });

  it("delegates the whole period question to the shared resolver", () => {
    // Parsing, Lagos boundaries, the inverted-range check, the future check and the
    // 12-month cap are one function, shared with the download route — not two
    // handlers' worth of inline validation that drifted apart once already.
    expect(handler).toContain("resolveStatementPeriod({ startDate, endDate, month, year })");
    expect(handler).toContain("if (!period.ok)");
    expect(handler).toContain("code: period.code");
  });

  it("no longer parses the month inline, in any timezone", () => {
    // `new Date(y, m - 1, 1)` is midnight wherever the container runs. Railway runs
    // UTC, so an August statement covered 01 Aug 01:00 → 01 Sept 00:59 Lagos.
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
    // Shorthand or explicit — what matters is that the body carries the range and
    // not a month.
    expect(call).toMatch(/\bstartDate\b/);
    expect(call).toMatch(/\bendDate\b/);
    expect(call).not.toMatch(/\bmonth\b/);
    // The field the server used to demand and the client rightly omits.
    expect(call).not.toMatch(/\bemail:/);
  });

  it("and the mobile client sends the same shape", () => {
    // Same endpoint, same body, per the unified-backend rule: whatever the platform,
    // the period contract is one contract.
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
    // The messages a customer sees for a bad range are the messages this route would
    // have returned, because both screens call the same resolver before asking.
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
    // The old private parser and its own, different cap.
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


/**
 * The covering note itself.
 *
 * The template used to reprint the statement's figures — opening balance, money in,
 * money out, transaction count, closing balance — and the verification reference, in
 * the email body. That is a second copy of the document's own content in a medium
 * that carries none of the document's guarantees: not signed, not verifiable, and
 * free to disagree with the PDF once either side is edited.
 *
 * So the body is now a covering note and nothing more. These tests hold that line,
 * because the figures are the sort of thing that gets helpfully added back.
 */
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
    // The period exactly as the label gives it — a custom range, not a month name,
    // now that a customer can ask for one.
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
    // The naira entity only ever appeared in the summary panel. No sign, no figures.
    expect(html).not.toContain("&#8358;");
  });

  it("does not carry the verification reference or the verify link", async () => {
    const html = await render();
    expect(html).not.toContain("VERIFICATION REFERENCE");
    expect(html).not.toContain("verify-statement");
  });

  it("cannot be handed the figures even by mistake", async () => {
    // The parameters are gone from the signature, not merely unused by the template,
    // so a caller that tries to pass them fails to compile rather than passing
    // silently. Asserted on the source because a type error is not observable here.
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
    // The registration number stays: it is what identifies the company.
    expect(html).toContain("RC: 9753253");
  });

  it("is prose, with no data panel of any kind", async () => {
    /*
     * The property: the covering email must not reprint the statement. The figures live in the PDF,
     * which is access-controlled and verifiable; an email is forwarded, quoted and left in an inbox,
     * so a balance summary in the covering note is the same data with none of the protection.
     *
     * ── THE PROXY WAS `<table`, AND IT STOPPED MEANING THIS ──────────────────────
     *
     * Banning table tags worked while this template hand-rolled a `<div>` document of its own, and
     * "every version that reprinted the statement did it in a table" was true of those versions.
     *
     * That div shell is gone. It carried a fourth, divergent footer — a different support address
     * (`info@`) from every other PulsePay email, and no anti-phishing line on the one message most
     * worth forging — so the template now renders through the shared `emailWrapper`, which like every
     * HTML email in existence lays out in tables. The old assertion would now fail on the shell
     * rather than on a data panel: it would forbid the fix and permit the defect.
     *
     * So it asserts the thing it was always a proxy for. `openingBalance` and friends are already
     * absent from the SIGNATURE (see above), which is the stronger guarantee; this covers the case of
     * a figure arriving through one of the three parameters that ARE passed.
     */
    const html = await render();
    for (const forbidden of ["Opening balance", "Closing balance", "Total in", "Total out"]) {
      expect(html, `the covering email reprints "${forbidden}"`).not.toContain(forbidden);
    }
    // The amount panel is how a figure would be displayed if one were ever added.
    expect(html, "an amount panel means the statement is being reprinted").not.toContain(
      "AMOUNT",
    );
    /*
     * And no detail table in the CONTENT. Scoped to the body, because the shell is tables all the
     * way down and the distinction is what the customer reads, not how it is laid out.
     */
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
