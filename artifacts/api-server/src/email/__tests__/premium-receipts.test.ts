/**
 * The receipts, and the house style every email now shares.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was wrong
 *
 * The templates had grown into fourteen different-looking products. Every message opened with a
 * saturated coral-to-ink gradient rectangle; each transaction type put its amount on a slab in a
 * different colour — red for a debit, green for a credit, purple for a bank transfer, amber for a
 * warning; call-to-action buttons came in four colours; and twenty-odd templates carried emoji in
 * the heading and in the subject line. It read as promotional mail, which is the one thing a debit
 * alert must not do: a customer who files PulsePay under newsletters stops reading the message that
 * tells them money left their account.
 *
 * The receipts were worse than inconsistent, they were incomplete. Debits, credits and bill
 * purchases were three unrelated tables with different fields in different orders. None carried a
 * reference, so a customer ringing about "the transfer on Saturday" had nothing to quote. None
 * offered the receipt itself. And two printed the recipient's FULL account number into a mailbox
 * that gets forwarded and read over shoulders.
 *
 * ## What is pinned here
 *
 * The house style, asserted against rendered output rather than against the source, because what
 * matters is what lands in the inbox. And the receipt contract: reference, counterparty, bank,
 * MASKED account, and one way to get the document.
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const email = await import("../../email.js");

const RECEIPT_ARGS = {
  bankTransfer: {
    firstName: "Godson",
    amount: 45_000,
    fee: 25,
    accountName: "Chinaza Blessing Okeke",
    bankName: "Guaranty Trust Bank",
    accountNumber: "0123456789",
    narration: "Rent balance",
    newBalance: 128_450.75,
    transactionId: 8920,
  },
  received: {
    firstName: "Godson",
    amount: 12_500,
    senderName: "Adaeze Nwosu",
    note: "For the tickets",
    newBalance: 140_950.75,
    transactionId: 8921,
    reference: "PP-XFER-90218",
  },
  sent: {
    firstName: "Godson",
    amount: 5_000,
    recipientName: "Musa Bello",
    note: "Lunch",
    newBalance: 90_000,
    transactionId: 8922,
  },
};

/** Every rendered receipt, so a rule can be asserted across all three at once. */
function allReceipts(): Array<[string, string]> {
  return [
    ["bank transfer", email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer)],
    ["money received", email.transferReceivedEmailHtml(RECEIPT_ARGS.received)],
    ["transfer sent", email.transferSentEmailHtml(RECEIPT_ARGS.sent)],
  ];
}

/** A representative spread across the whole template set, not only the receipts. */
function assortedEmails(): Array<[string, string]> {
  return [
    ...allReceipts(),
    ["welcome", email.welcomeEmailHtml("Godson")],
    ["bvn verified", email.bvnVerifiedEmailHtml("Godson")],
    ["bvn failed", email.bvnFailedEmailHtml("Godson", "Name mismatch")],
  ];
}

describe("the logo header", () => {
  it("shows the brand mark from a stable public https URL", () => {
    /*
     * A raster PNG, and https. Gmail strips SVG and both Gmail and Outlook drop data URIs, so those
     * are not alternatives — they are ways for the header to arrive empty.
     */
    const html = email.welcomeEmailHtml("Godson");
    expect(html).toContain('src="https://pulsepay.com.ng/brand/pulsepay-mark-192.png"');
    expect(html).not.toMatch(/src="data:/);
    expect(html).not.toMatch(/src="[^"]*\.svg"/);
  });

  it("serves a mark that is 4x its rendered size, so it is not soft on a phone", () => {
    const html = email.welcomeEmailHtml("Godson");
    expect(html).toMatch(/pulsepay-mark-192\.png[^>]*width="36"/);
  });

  it("gives the mark an EMPTY alt, so a blocked image does not print the name twice", () => {
    /*
     * The wordmark beside it is live text. `alt="PulsePay"` would render next to it and the header
     * would read "PulsePay PulsePay" for every customer with images off — which is most of Outlook.
     */
    const html = email.welcomeEmailHtml("Godson");
    const img = html.match(/<img[^>]*pulsepay-mark-192[^>]*>/)?.[0] ?? "";
    expect(img).toContain('alt=""');
  });

  it("sets the wordmark as text, in the real two-tone lock-up", () => {
    // Text survives image blocking, stays crisp at any density, and ships no bytes.
    const html = email.welcomeEmailHtml("Godson");
    expect(html).toContain(`color:${email.EMAIL_BRAND.ink};">Pulse`);
    expect(html).toContain(`color:${email.EMAIL_BRAND.coral};">Pay`);
  });

  it("has no gradient slab anywhere", () => {
    /*
     * THE change. A saturated rectangle across the top of every message is the visual signature of
     * a marketing blast. Asserted across the whole spread, because the masthead is shared and a
     * template that builds its own would escape a single-template check —
     * `statementDeliveryEmailHtml` used to do exactly that.
     */
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} still paints a gradient`).not.toMatch(/linear-gradient/);
    }
  });
});

describe("one accent colour, used for one thing", () => {
  it("puts the amount in ink on a hairline panel, not white on a coloured slab", () => {
    /*
     * The amount panel was the main offender: a different fill per transaction type, which is what
     * made the emails look like different products. It is now one panel, and the figure is ink.
     */
    for (const [name, html] of allReceipts()) {
      expect(html, `${name} amount panel lost its border`).toMatch(
        new RegExp(`border:1px solid ${email.EMAIL_BRAND.line};border-radius:12px;background:#FFFBFA`),
      );
      expect(html, `${name} still prints the amount in white`).not.toMatch(
        /font-size:3[0-9]px;font-weight:800;color:#ffffff/,
      );
    }
  });

  it("uses the brand colour as a fill ONLY on the action button", () => {
    /*
     * `bgcolor` is the attribute Outlook honours — it renders through Word, which drops `background`
     * on an inline element, so a styled anchor arrives as white text on white.
     */
    for (const [name, html] of allReceipts()) {
      const fills = html.match(new RegExp(`bgcolor="${email.EMAIL_BRAND.coral}"`, "g")) ?? [];
      expect(fills.length, `${name} should have exactly one coral fill`).toBe(1);
    }
  });

  it("has no red, green or purple button left anywhere", () => {
    // Four button colours meant none of them signalled "press this".
    for (const [name, html] of assortedEmails()) {
      for (const stray of ["#dc2626", "#16a34a", "#7c3aed", "#d97706"]) {
        expect(html, `${name} still has a ${stray} button`).not.toMatch(
          new RegExp(`display:inline-block;padding:1[0-9]px [0-9]+px;background:${stray}`),
        );
      }
    }
  });
});

describe("no emoji in anything a customer reads", () => {
  const EMOJI =
    /[\u{1F300}-\u{1FAFF}\u{1F000}-\u{1F0FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{2705}\u{274C}\u{23F8}]/u;

  it("renders no emoji in any template", () => {
    for (const [name, html] of assortedEmails()) {
      const found = html.match(new RegExp(EMOJI, "gu"));
      expect(found, `${name} renders emoji: ${found?.join(" ")}`).toBeNull();
    }
  });

  it("leaves behind no empty span where a glyph used to be", () => {
    /*
     * Stripping the glyph out of a 64px tinted disc leaves a coloured circle with nothing in it,
     * which is worse than the emoji was. The discs were removed whole.
     */
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} has an empty glyph span`).not.toMatch(/<span[^>]*><\/span>/);
      expect(html, `${name} still has an icon disc`).not.toMatch(/width:64px;height:64px/);
    }
  });
});

describe("the customer reference", () => {
  it("prefers the real ledger reference when there is one", () => {
    /*
     * The whole point. A prettier parallel identifier would give a customer something to read out
     * that nothing can be looked up by, which is worse than no reference at all.
     */
    expect(email.customerReference({ reference: "PP-XFER-90218", transactionId: 8921 })).toBe(
      "PP-XFER-90218",
    );
  });

  it("falls back to TXN-YYYYMMDD-NNNN, derived from the transaction id", () => {
    const at = new Date(2026, 8, 6); // 6 September 2026, local — the format is for a human.
    expect(email.customerReference({ transactionId: 8920, at })).toBe("TXN-20260906-8920");
  });

  it("is deterministic, so the email, the app and support all show the same string", () => {
    const at = new Date(2026, 8, 6);
    const once = email.customerReference({ transactionId: 4242, at });
    const twice = email.customerReference({ transactionId: 4242, at });
    expect(once).toBe(twice);
    // And the id is recoverable from it, which is what makes it findable.
    expect(once).toContain("4242");
  });

  it("pads a short id rather than emitting a ragged reference", () => {
    const at = new Date(2026, 8, 6);
    expect(email.customerReference({ transactionId: 7, at })).toBe("TXN-20260906-0007");
  });

  it("still produces something when it knows nothing", () => {
    // A receipt with no reference at all is worse than one with a date-only reference.
    expect(email.customerReference({ at: new Date(2026, 8, 6) })).toBe("TXN-20260906-0000");
  });
});

describe("every receipt carries the same contract", () => {
  it("shows a reference", () => {
    for (const [name, html] of allReceipts()) {
      expect(html, `${name} has no reference row`).toContain("Reference");
    }
    expect(email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer)).toContain("TXN-");
    // And the real one wins where it exists.
    expect(email.transferReceivedEmailHtml(RECEIPT_ARGS.received)).toContain("PP-XFER-90218");
  });

  it("names the counterparty, and labels the direction correctly", () => {
    /*
     * One neutral label would read wrongly in one direction: a credit receipt saying
     * "Recipient: Adaeze" tells the customer they paid Adaeze when Adaeze paid them.
     */
    const out = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(out).toContain("Recipient");
    expect(out).toContain("Chinaza Blessing Okeke");

    const inbound = email.transferReceivedEmailHtml(RECEIPT_ARGS.received);
    expect(inbound).toContain("From");
    expect(inbound).toContain("Adaeze Nwosu");
    expect(inbound).not.toContain(">Recipient<");
  });

  it("names the recipient's bank", () => {
    const html = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(html).toContain("Recipient bank");
    expect(html).toContain("Guaranty Trust Bank");
  });

  it("MASKS the account number, and never prints it in full", () => {
    /*
     * The defect this fixes. An email sits in a mailbox for years, gets forwarded, and is read on a
     * screen in a public place — a full NUBAN in one is a disclosure with no expiry. The last four
     * are what a customer needs to recognise which account they paid.
     */
    const html = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(html).not.toContain("0123456789");
    expect(html).toContain("6789");
    expect(html).toMatch(/[\u2022]{6}6789/);
  });

  it("offers the receipt document", () => {
    for (const [name, html] of allReceipts()) {
      expect(html, `${name} has no receipt action`).toContain("Download PDF receipt");
    }
  });

  it("links the receipt behind authentication, not to a bare document URL", () => {
    /*
     * The receipt names a beneficiary and an account. A link that renders it without a session is a
     * standing disclosure sitting in an inbox — the same reasoning that makes admin document links
     * 60-second tokens. And `https://`, not the custom scheme, so it opens the app where the app is
     * installed and the web app everywhere else; `pulsepay://` in an email body is a dead link on
     * every desktop client.
     */
    const html = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(html).toContain("https://pulsepay.com.ng/transaction/8920");
    expect(html).not.toMatch(/pulsepay:\/\//);
    expect(html).not.toMatch(/href="[^"]*\.pdf/);
  });

  it("sets the reference and the account number in a monospace face", () => {
    // Proportional digits make 1 and 7, and 0 and O, close enough to misread down a phone line.
    const html = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(html).toMatch(/monospace[^>]*>TXN-/);
  });

  it("states the total debited apart from the row list", () => {
    // The figure the customer reconciles against their balance. Buried as the seventh row of a
    // list is how somebody concludes they were charged the wrong amount.
    const html = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(html).toContain("Total debited");
    expect(html).toContain("45,025");
  });

  it("carries an inbox preview line, so the subject is not the only thing to go on", () => {
    for (const [name, html] of allReceipts()) {
      expect(html, `${name} has no preheader`).toMatch(/display:none;font-size:1px/);
    }
    expect(email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer)).toContain(
      "Chinaza Blessing Okeke",
    );
  });
});

describe("the footer says what a phishing copy will not", () => {
  it("tells the customer we never ask for a PIN or a code by email", () => {
    /*
     * A transactional notice that never says this is the notice a forgery is modelled on. Saying it
     * every time is what makes its absence a signal.
     */
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} lost the anti-phishing line`).toMatch(
        /never ask you\s+for your PIN, password or a one-time code/,
      );
    }
  });

  it("names the operating company", () => {
    expect(email.welcomeEmailHtml("Godson")).toContain("ENICE Group");
  });
});

describe("customer-supplied text cannot become markup", () => {
  it("escapes a name in the greeting and in the counterparty row", () => {
    /*
     * These values are whatever the customer typed. A name containing a tag becomes markup in
     * whatever renders the message, including the support inbox.
     */
    const html = email.transferSentEmailHtml({
      ...RECEIPT_ARGS.sent,
      firstName: '<img src=x onerror="alert(1)">',
      recipientName: "<script>bad()</script>",
    });
    expect(html).not.toContain("<script>bad()");
    expect(html).not.toContain('onerror="alert(1)"');
    expect(html).toContain("&lt;script&gt;");
  });
});
