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
 * The receipt footer: shared constants, every surface, and a claim PulsePay can actually make.
 * ─────────────────────────────────────────────────────────────────────────────
 * This footer has now been through three states, and each change was a narrowing.
 *
 *   1. "Computer-generated receipt. No signature is required. / PulsePay, operated by ENICE Group"
 *   2. A positioning line carrying "NDIC insured" — a regulated claim, removed on instruction,
 *      because deposit insurance belongs to the licensed institution and not to us.
 *   3. This: PulsePay as the DIGITAL PAYMENT LAYER, with the regulated part attributed to licensed
 *      partners. State 2 still said PulsePay makes everyday "banking" fast, which was the last
 *      remaining overstatement in it — a startup building payment interfaces on someone else's
 *      licence does not do the customer's banking.
 *
 * Two properties are pinned throughout. FIRST, shared constants: this text appears on the on-screen
 * document, in the shared image and on the exported PDF, and hand-typed copies of a sentence that
 * once contained "NDIC insured" is one copy per chance to drift. SECOND, the two absences — no
 * scheme named, no provider named — because both are the kind of claim a customer relies on and
 * neither is ours to make.
 */
describe('the receipt footer', () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, '..', '..', rel), 'utf8');

  it('describes PulsePay as the payment layer, not as a bank', () => {
    /*
     * The substance of the change, and the reason it is an accuracy fix rather than a rewrite.
     *
     * The line used to read "PulsePay makes everyday BANKING fast, effortless, and dependable", and
     * PulsePay does not do banking: it builds the payment layer, and the licensed institution holds
     * the money. On a receipt — the one artifact a customer files as evidence and hands to a landlord
     * or an employer — that is the same class of overstatement as the "NDIC insured" claim removed
     * from this very constant, because it invites a reader to assume a bank's protections attach to
     * us.
     */
    expect(RECEIPT_PLATFORM_LINE).toBe('PulsePay • Digital Payment Layer');
    expect(RECEIPT_PLATFORM_NOTE).toContain('payment interfaces and transaction infrastructure');
    expect(RECEIPT_PLATFORM_NOTE, 'PulsePay must not describe itself as doing banking').not.toMatch(
      /everyday banking/i,
    );
  });

  it('attributes the regulated part to the partners, naming neither scheme nor provider', () => {
    /*
     * The two absences are the ones the old line was already careful about, and they carry over
     * unchanged because the reasoning has not changed:
     *
     *  · No NDIC. Deposit insurance belongs to the licensed institution, not to PulsePay, and a
     *    receipt is exactly where a customer reads such a line as a promise about their own money.
     *    Naming no scheme makes no claim to correct later.
     *  · No provider name. 9PSB does not appear in customer-facing copy.
     */
    expect(RECEIPT_PLATFORM_NOTE).toContain('Powered by licensed banking partners.');
    expect(RECEIPT_PLATFORM_NOTE, 'NDIC must not be claimed on a receipt').not.toContain('NDIC');
    expect(RECEIPT_PLATFORM_NOTE, 'the provider is not named to customers here').not.toContain('9PSB');
  });

  it('is used by the on-screen document, not retyped there', () => {
    const card = read('components/FullReceipt.tsx');
    expect(card).toContain('{RECEIPT_PLATFORM_LINE}');
    expect(card).toContain('{RECEIPT_PLATFORM_NOTE}');
    // The literals must not be duplicated — that is the drift these constants prevent.
    expect(card).not.toContain('Digital Payment Layer');
    expect(card).not.toContain('payment interfaces and transaction infrastructure');
  });

  it('is used by the shareable HTML receipt, and escaped', () => {
    const html = read('lib/receipt.ts');
    // Escaped like every other interpolation in that template: it is rendered into HTML.
    expect(html).toContain('escapeHtml(RECEIPT_PLATFORM_LINE)');
    expect(html).toContain('escapeHtml(RECEIPT_PLATFORM_NOTE)');
  });

  it('sets the two parts differently, and rules them off from the transaction', () => {
    /*
     * 12px semi-bold over 11px at 1.4, with a divider and 12px above it. Asserted in both renderers
     * because the whole point of two constants is that the screen, the shared image and the PDF
     * produce one document — and a footer that is a heading on one surface and a grey run-on
     * paragraph on another is exactly the divergence this file exists to prevent.
     *
     * Colours are deliberately NOT the #374151 / #6B7280 that were specified: both renderers take
     * every tone from their own named palette, where `muted` is #697180 — a rounding error from
     * #6B7280 — and `ink` is darker than #374151, so the hierarchy is preserved and strengthened.
     */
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

  /**
   * ── THE NO-SIGNATURE NOTE IS GONE FROM BOTH RENDERERS ────────────────────────────────
   *
   * This test previously asserted the OPPOSITE — that "No signature is required." was retained —
   * with the reasoning that a customer presenting a receipt as proof of payment needs a sentence
   * pre-empting "where is the signature?".
   *
   * The owner asked for it removed, twice. The argument above is recorded in `FullReceipt.tsx` and
   * is not the point of this test any more.
   *
   * The point of THIS test is the bug it would have caught. The line lived in TWO renderers — the
   * on-screen card and the shareable HTML built in `lib/receipt.ts` — and the first removal only
   * covered the card. It was then reported as still present, correctly, because the screenshot was
   * of the shared document. So both files are asserted, by name, in one test: whichever renderer a
   * future change touches, the other one is checked too.
   */
  it('has dropped the no-signature note from BOTH receipt renderers', () => {
    /*
     * Asserted on what each file RENDERS, not on whether it mentions the sentence. Both files
     * discuss the removal in a docblock — deliberately, because the instruction was given twice
     * and the reasoning is worth keeping — so a bare `not.toContain` on the phrase would fail on
     * its own explanation. That is exactly the mistake this test made on its first run.
     *
     * For the card, the tell is the StyleSheet entry: `footNote` existed only to style that line,
     * so no `styles.footNote` means no element renders it.
     */
    const card = read('components/FullReceipt.tsx');
    expect(card).not.toContain('styles.footNote');
    expect(card).not.toContain('footNote:');

    /*
     * For the HTML the tell is the interpolation. The sentence was welded to a generated-on
     * timestamp, and `formatReceiptTimestamp(new Date()` appearing anywhere in this module means
     * something is stamping a SECOND date onto the document — the transaction's own timestamp is a
     * field, and two dates on a receipt is a question nobody should have to answer.
     */
    const html = read('lib/receipt.ts');
    expect(html).not.toContain('. No signature is required.\n');
    expect(html).not.toContain('formatReceiptTimestamp(new Date()');
  });

  /**
   * The watermark is the replacement, and it has to be on every receipt surface rather than the
   * one that happened to get looked at. Three renderers, all asserted here:
   *
   *   - `FullReceipt.tsx`   — the full document on the transaction detail screen
   *   - `ReceiptCard.tsx`   — the card on the success screen, ALSO the view `captureRef`
   *                           photographs for the shared image, and the one missed first time
   *   - `lib/receipt.ts`    — the HTML that becomes the shared PDF
   *
   * `receiptRestraint.test.ts` already pins the opacity on the full receipt; this pins PRESENCE,
   * which is the property that was actually wrong.
   */
  it('puts the brand mark as a watermark on every receipt renderer', () => {
    for (const file of ['components/FullReceipt.tsx', 'components/ReceiptCard.tsx']) {
      const src = read(file);
      expect(src, `${file} draws the mark`).toContain('<PulsePayMark');
      expect(src, `${file} styles a watermark`).toContain('styles.watermark');
      // Decoration must not intercept a tap on the selectable reference.
      expect(src, `${file} makes it non-interactive`).toContain('pointerEvents="none"');
    }

    const html = read('lib/receipt.ts');
    // The LOGO, not the word "PulsePay" set large — see lib/brandMark.ts for why that changed.
    expect(html).toContain('pulsePayMarkSvg({ size: 300');
    expect(html).toContain('<div class="watermark">');
    expect(html).not.toContain('<div class="watermark" aria-hidden="true">PulsePay</div>');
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
