/**
 * "i cannot download standard file or phot for transfer and airtime".
 *
 * "Share receipt" called `Share.share({ message })` with five lines of plain text. The
 * Android sheet said "Sharing text", no file was produced, nothing landed in Downloads, and
 * nothing could be attached to an email. A receipt is evidence — for a dispute, an expense
 * claim, a landlord — and pasted text is not evidence.
 *
 * The document is now generated from a pure function, which is what makes the things most
 * likely to be wrong on a receipt — the money, the date, the reference, and whether it
 * claims a payment succeeded — assertable here instead of checked by eye on a handset.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RECEIPT_TAGLINE } from "../receipt";

import {
  buildReceiptHtml,
  escapeHtml,
  formatReceiptTimestamp,
  receiptFileName,
  type ReceiptData,
} from "../receipt";

const BASE: ReceiptData = {
  title: "Transfer to bank",
  amount: "₦1,500.00",
  incoming: false,
  statusLabel: "Successful",
  statusTone: "success",
  reference: "PP-9F3A1B0C",
  createdAt: "2026-08-25T18:40:24.591Z",
  accountName: "Ada Obi",
  accountNumber: "1100091427",
  rows: [
    { label: "Type", value: "Transfer to bank" },
    { label: "Status", value: "Successful" },
    { label: "Amount", value: "₦1,500.00" },
  ],
};

/**
 * What a person reads off the page, with the markup taken out.
 *
 * The sign lives in its own `<span>` so it can opt out of the headline's negative tracking — at
 * 42px the "-₦" pair collided and the figure looked struck through. That is a rendering fix, but
 * it broke assertions that matched `-₦1,500.00` as one string in the source.
 *
 * Asserting on the stripped text is the better test anyway: it checks that the sign and the
 * amount end up adjacent to the READER, which is the actual requirement, and it stays true
 * however the markup is arranged next.
 */
const readable = (html: string): string =>
  html
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ");

describe("the money and the reference are on the document", () => {
  it("prints the amount exactly as given, with a direction sign", () => {
    // Formatting is the caller's job precisely so the receipt cannot round or re-format a
    // figure differently from the screen it was generated from.
    const out = buildReceiptHtml(BASE);
    expect(out).toContain("₦1,500.00");
    expect(readable(out)).toContain("-₦1,500.00");
  });

  it("marks incoming money with a plus, not a minus", () => {
    const out = buildReceiptHtml({ ...BASE, incoming: true });
    expect(readable(out)).toContain("+₦1,500.00");
    expect(readable(out)).not.toContain("-₦1,500.00");
    expect(out).toContain("Amount received");
  });

  it("keeps the sign out of the headline's tracking, or it overlaps the naira mark", () => {
    /*
     * The specific regression. `letter-spacing: -1.7px` is right for a long numeral and wrong for
     * a sign followed by a currency mark: the minus landed across the naira glyph's crossbars.
     * Only visible by rendering the document, so it is pinned here.
     */
    const out = buildReceiptHtml(BASE);
    expect(out).toContain('<span class="sign">-</span>');
    expect(out).toMatch(/\.amount \.sign \{[^}]*letter-spacing: 0/);
  });

  it("includes the reference the customer would quote to support", () => {
    expect(buildReceiptHtml(BASE)).toContain("PP-9F3A1B0C");
  });

  it("omits the reference block entirely rather than printing a placeholder", () => {
    /*
     * The old text receipt printed "Reference: N/A". A receipt asserting a reference of
     * "N/A" is worse than one that does not mention references: somebody quotes it to
     * support, and support searches for it.
     */
    const out = buildReceiptHtml({ ...BASE, reference: null });
    expect(out).not.toMatch(/N\/A/);
    expect(out).not.toContain("Reference</div>");
  });

  it("drops empty rows instead of rendering blank lines", () => {
    const out = buildReceiptHtml({
      ...BASE,
      rows: [
        { label: "Type", value: "Airtime" },
        { label: "Note", value: "" },
        { label: "Transfer note", value: "   " },
      ],
    });
    expect(out).toContain("Airtime");
    expect(out).not.toContain(">Note<");
    expect(out).not.toContain(">Transfer note<");
  });
});

describe("it does not claim a payment that did not happen", () => {
  it("confirms completion only for a successful transaction", () => {
    expect(buildReceiptHtml(BASE)).toMatch(/confirms the transaction above was completed/i);
  });

  it("says plainly that a pending transaction is not confirmation", () => {
    /*
     * The most important assertion in this file. A receipt for a pending transfer is
     * evidence it was ATTEMPTED. Printing confirmation wording under a pending status is
     * how a receipt becomes a document somebody relies on wrongly — and it would be handed
     * to a landlord or an employer.
     */
    const out = buildReceiptHtml({ ...BASE, statusLabel: "Pending", statusTone: "pending" });
    expect(out).toMatch(/not confirmation of a completed payment/i);
    expect(out).not.toMatch(/confirms the transaction above was completed/i);
  });

  it("says a failed transaction did not complete", () => {
    const out = buildReceiptHtml({ ...BASE, statusLabel: "Failed", statusTone: "destructive" });
    expect(out).toMatch(/did not complete/i);
    expect(out).not.toMatch(/confirms the transaction above was completed/i);
  });

  it("shows the status prominently, not only in the footnote", () => {
    const out = buildReceiptHtml({ ...BASE, statusLabel: "Pending", statusTone: "pending" });
    // The pill became a drawn disc plus the word in the status colour — a tinted pill was one of
    // four things competing for attention on the old page. The word is what must be prominent.
    expect(out).toMatch(/class="statusword">Pending</);
  });
});

describe("customer-supplied text cannot break or hijack the document", () => {
  it("escapes markup in a transfer note", () => {
    /*
     * A transfer note is customer-controlled text landing in a markup document. That it is
     * the customer's OWN note is not a defence: receipts get forwarded, so the payer's note
     * is attacker-controlled from the payee's point of view.
     */
    const out = buildReceiptHtml({
      ...BASE,
      rows: [{ label: "Note", value: '</style><script>alert(1)</script>' }],
    });
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;");
  });

  it("escapes the title, the amount, the status and the reference", () => {
    const out = buildReceiptHtml({
      ...BASE,
      title: "<b>bold</b>",
      amount: "<i>1</i>",
      statusLabel: "<u>ok</u>",
      reference: "<em>ref</em>",
      accountName: "<h1>name</h1>",
    });
    for (const tag of ["<b>", "<i>", "<u>", "<em>", "<h1>"]) {
      expect(out, `${tag} survived escaping`).not.toContain(tag);
    }
  });

  it("escapes every character that matters", () => {
    expect(escapeHtml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });

  it("treats null and undefined as empty rather than printing them", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
  });
});

describe("the filename can be found again", () => {
  it("carries the type, the date and the reference", () => {
    const name = receiptFileName(BASE, "pdf");
    expect(name).toMatch(/^PulsePay-Transfer-to-bank-2026-08-25-PP-9F3A1B0C\.pdf$/);
  });

  it("uses the requested extension", () => {
    expect(receiptFileName(BASE, "png")).toMatch(/\.png$/);
  });

  it("strips characters a filesystem or share target would reject", () => {
    /*
     * A reference is provider-controlled. A stray slash would silently create a directory
     * or fail the write, and the customer would see "could not save" with no explanation.
     */
    const name = receiptFileName(
      { ...BASE, title: "Transfer / bank: NGN", reference: "../../etc/passwd" },
      "pdf",
    );
    expect(name).not.toMatch(/[/\\:]/);
    expect(name).not.toContain("..");
  });

  it("still produces a usable name with nothing to work from", () => {
    const name = receiptFileName({ title: "", reference: null, createdAt: null }, "pdf");
    expect(name).toBe("PulsePay-receipt.pdf");
  });

  it("does not put the transaction on the wrong day", () => {
    // Local date, matching what the receipt prints. A UTC date in the filename only would
    // disagree with the document for a late-evening Lagos transaction.
    const iso = "2026-08-25T18:40:24.591Z";
    const expected = new Date(iso);
    const name = receiptFileName({ title: "x", reference: null, createdAt: iso }, "pdf");
    expect(name).toContain(String(expected.getFullYear()));
    expect(name).toContain(String(expected.getDate()).padStart(2, "0"));
  });

  it("survives an unparseable date instead of writing 'Invalid Date'", () => {
    const name = receiptFileName({ title: "x", reference: null, createdAt: "not a date" }, "pdf");
    expect(name).not.toMatch(/NaN|Invalid/);
  });
});

describe("timestamps", () => {
  it("renders a date and a time together", () => {
    const out = formatReceiptTimestamp("2026-08-25T18:40:24.591Z");
    expect(out).toMatch(/2026/);
    expect(out).toContain(" at ");
  });

  it("degrades to a dash rather than printing Invalid Date", () => {
    expect(formatReceiptTimestamp(null)).toBe("—");
    expect(formatReceiptTimestamp(undefined)).toBe("—");
    expect(formatReceiptTimestamp("nonsense")).toBe("—");
  });
});

describe("the document is self-contained", () => {
  it("references no remote asset", () => {
    /*
     * No webfont, no logo URL, no stylesheet. A receipt has to render identically offline
     * and on a poor connection — a document that reaches for a remote font produces a blank
     * or reflowed page on the one occasion somebody actually needs it, and a Nigerian
     * mobile connection is exactly that occasion.
     */
    const out = buildReceiptHtml(BASE);
    expect(out).not.toMatch(/https?:\/\//);
    expect(out).not.toMatch(/<link\b/);
    expect(out).not.toMatch(/@import/);
    expect(out).not.toMatch(/<img\b/);
  });

  it("is a complete HTML document", () => {
    const out = buildReceiptHtml(BASE);
    expect(out.trimStart()).toMatch(/^<!DOCTYPE html>/);
    expect(out).toContain("</html>");
  });

  it("names the account holder when known, and omits the line when not", () => {
    expect(buildReceiptHtml(BASE)).toContain("Ada Obi");
    const anon = buildReceiptHtml({ ...BASE, accountName: null, accountNumber: null });
    expect(anon).not.toContain("Ada Obi");
    // And does not leave a stray separator behind.
    expect(anon).not.toMatch(/·\s*<\/div>/);
  });
});



/**
 * The receipt footer: one constant, both surfaces, and the functional line kept.
 * ─────────────────────────────────────────────────────────────────────────────
 * The footer used to read "Computer-generated receipt. No signature is required. / PulsePay,
 * operated by ENICE Group · pulsepay.com.ng" and was replaced at the owner's request with a
 * positioning line carrying a regulatory claim.
 *
 * Two properties are worth pinning. First, ONE constant: the string appears on the in-app receipt
 * card and on the shareable HTML/PDF receipt, and two hand-typed copies of a sentence containing
 * "NDIC insured" is two chances for one of them to drift. Second, the no-signature note survives —
 * a customer presenting a receipt to a landlord or an embassy is proving a payment, and that
 * sentence is what stops the absence of a wet signature being read as a defect.
 */
describe('the receipt footer', () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, '..', '..', rel), 'utf8');

  it('is defined once and exported', () => {
    expect(RECEIPT_TAGLINE).toContain('Instant payments.');
    expect(RECEIPT_TAGLINE).toContain('Powered by a licensed financial institution.');
    expect(RECEIPT_TAGLINE).toContain('NDIC insured.');
  });

  it('is used by the in-app receipt card, not retyped there', () => {
    const card = read('components/FullReceipt.tsx');
    expect(card).toContain('{RECEIPT_TAGLINE}');
    // The literal must not be duplicated — that is the drift this constant prevents.
    expect(card).not.toContain('Instant payments.');
  });

  it('is used by the shareable HTML receipt, and escaped', () => {
    const html = read('lib/receipt.ts');
    // Escaped like every other interpolation in that template: it is rendered into HTML.
    expect(html).toContain('escapeHtml(RECEIPT_TAGLINE)');
  });

  it('drops the old operator footer', () => {
    const card = read('components/FullReceipt.tsx');
    expect(card).not.toContain('operated by ENICE Group · pulsepay.com.ng');
  });

  it('keeps the no-signature note, which is functional rather than decorative', () => {
    /*
     * Deliberately retained when the rest of the footer was replaced. A receipt is presented as
     * proof of payment, and this is the sentence that pre-empts "where is the signature?".
     */
    const card = read('components/FullReceipt.tsx');
    expect(card).toContain('No signature is required.');
  });

  it('does not put marketing copy on the shared email footer or the statement PDF', () => {
    /*
     * `emailWrapper` renders its footer for EVERY email including fraud alerts, and the statement
     * footer is one pdfkit line with `lineBreak: false` inside a measured width. Neither is a
     * receipt. Asserted so a later "make it consistent everywhere" pass has to read the reasoning
     * first.
     */
    const email = readFileSync(
      join(__dirname, '..', '..', '..', 'api-server', 'src', 'email.ts'),
      'utf8',
    );
    const statements = readFileSync(
      join(__dirname, '..', '..', '..', 'api-server', 'src', 'statements.ts'),
      'utf8',
    );
    expect(email).not.toContain('Instant payments.');
    expect(statements).not.toContain('Instant payments.');
  });
});
