import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RECEIPT_PLATFORM_LINE, RECEIPT_PLATFORM_NOTE } from "../receipt";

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

const readable = (html: string): string =>
  html
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ");

describe("the money and the reference are on the document", () => {
  it("prints the amount exactly as given, with a direction sign", () => {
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
    const out = buildReceiptHtml(BASE);
    expect(out).toContain('<span class="sign">-</span>');
    expect(out).toMatch(/\.amount \.sign \{[^}]*letter-spacing: 0/);
  });

  it("includes the reference the customer would quote to support", () => {
    expect(buildReceiptHtml(BASE)).toContain("PP-9F3A1B0C");
  });

  it("omits the reference block entirely rather than printing a placeholder", () => {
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
    expect(out).toMatch(/class="statusword">Pending</);
  });
});

describe("customer-supplied text cannot break or hijack the document", () => {
  it("escapes markup in a transfer note", () => {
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
    expect(anon).not.toMatch(/·\s*<\/div>/);
  });
});

describe('the receipt footer', () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, '..', '..', rel), 'utf8');

  it('describes PulsePay as the payment layer, not as a bank', () => {
    expect(RECEIPT_PLATFORM_LINE).toBe('PulsePay • Digital Payment Layer');
    expect(RECEIPT_PLATFORM_NOTE).toContain('payment interfaces and transaction infrastructure');
    expect(RECEIPT_PLATFORM_NOTE, 'PulsePay must not describe itself as doing banking').not.toMatch(
      /everyday banking/i,
    );
  });

  it('attributes the regulated part to the partners, naming neither scheme nor provider', () => {
    expect(RECEIPT_PLATFORM_NOTE).toContain('Powered by licensed banking partners.');
    expect(RECEIPT_PLATFORM_NOTE, 'NDIC must not be claimed on a receipt').not.toContain('NDIC');
    expect(RECEIPT_PLATFORM_NOTE, 'the provider is not named to customers here').not.toContain('9PSB');
  });

  it('is used by the on-screen document, not retyped there', () => {
    const card = read('components/FullReceipt.tsx');
    expect(card).toContain('{RECEIPT_PLATFORM_LINE}');
    expect(card).toContain('{RECEIPT_PLATFORM_NOTE}');
    expect(card).not.toContain('Digital Payment Layer');
    expect(card).not.toContain('payment interfaces and transaction infrastructure');
  });

  it('is used by the shareable HTML receipt, and escaped', () => {
    const html = read('lib/receipt.ts');
    expect(html).toContain('escapeHtml(RECEIPT_PLATFORM_LINE)');
    expect(html).toContain('escapeHtml(RECEIPT_PLATFORM_NOTE)');
  });

  it('sets the two parts differently, and rules them off from the transaction', () => {
    const html = read('lib/receipt.ts');
    expect(html).toMatch(/\.platform \{[^}]*border-top: 1px solid/);
    expect(html).toMatch(/\.platform \{[^}]*padding-top: 12px/);
    expect(html).toMatch(/\.platform-name \{[^}]*font-size: 12px; font-weight: 600/);
    expect(html).toMatch(/\.platform-note \{[^}]*font-size: 11px; line-height: 1\.4/);

    const card = read('components/FullReceipt.tsx');
    expect(card).toMatch(/platformName: \{[^}]*fontSize: 12/);
    expect(card).toMatch(/platformNote: \{[^}]*fontSize: 11/);
    expect(card).toMatch(/platform: \{[^}]*borderTopWidth/);
  });

  it('drops the old operator footer', () => {
    const card = read('components/FullReceipt.tsx');
    expect(card).not.toContain('operated by ENICE Group · pulsepay.com.ng');
  });

  it('has dropped the no-signature note from BOTH receipt renderers', () => {
    const card = read('components/FullReceipt.tsx');
    expect(card).not.toContain('styles.footNote');
    expect(card).not.toContain('footNote:');

    const html = read('lib/receipt.ts');
    expect(html).not.toContain('. No signature is required.\n');
    expect(html).not.toContain('formatReceiptTimestamp(new Date()');
  });

  it('puts the brand mark as a watermark on every receipt renderer', () => {
    for (const file of ['components/FullReceipt.tsx', 'components/ReceiptCard.tsx']) {
      const src = read(file);
      expect(src, `${file} draws the mark`).toContain('<PulsePayMark');
      expect(src, `${file} styles a watermark`).toContain('styles.watermark');
      expect(src, `${file} makes it non-interactive`).toContain('pointerEvents="none"');
    }

    const html = read('lib/receipt.ts');
    expect(html).toContain('pulsePayMarkSvg({ size: 300');
    expect(html).toContain('<div class="watermark">');
    expect(html).not.toContain('<div class="watermark" aria-hidden="true">PulsePay</div>');
  });

  it('does not put marketing copy on the shared email footer or the statement PDF', () => {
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
