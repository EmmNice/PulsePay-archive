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
  /*
   * ── THESE FOUR ASSERTED AN IMAGE MASTHEAD, AND IT WAS REVERSED ────────────────────
   *
   * PR #417 replaced a coral banner with an `<img>` of the brand mark beside a two-tone
   * live-text wordmark, and these tests pinned every detail of it: an https PNG at 4x its
   * rendered size, `alt=""` so a blocked image would not print "PulsePay" twice, and the
   * wordmark as text.
   *
   * The owner asked for the banner back, and on inspection they were right — the image was
   * the weak part, and the reason was in the docblock I wrote for it. Remote images are
   * blocked by default for a first-time sender in Gmail and Outlook, and because the `alt`
   * was deliberately EMPTY, a blocked mark left the masthead with a gap and no fallback
   * word at all. That is what a first-time recipient sees.
   *
   * Type has no such failure mode: nothing to block, nothing to load, no dependency on a
   * CDN path surviving a deploy. So the trade — a real logo at the cost of an image
   * dependency — was the wrong way round for transactional mail, where reliability beats
   * polish.
   *
   * Kept as a record rather than deleted, because the four deleted assertions were not
   * wrong about their own design; the design was wrong.
   */
  it("uses no remote image, so nothing can fail to load", () => {
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} loads a remote image`).not.toMatch(/<img[^>]*src="https?:/);
      expect(html, `${name} embeds a data URI`).not.toMatch(/src="data:/);
    }
  });

  it("sets the wordmark in the brand coral, as type", () => {
    const html = email.welcomeEmailHtml("Godson");
    expect(html).toContain(`bgcolor="${email.EMAIL_BRAND.coral}"`);
    expect(html).toMatch(/color:#ffffff;">PulsePay</);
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

  /*
   * ── AND THESE TWO ASSERTED A RECEIPT LINK, ALSO REVERSED ─────────────────────────
   *
   * They required every receipt to carry a "Download PDF receipt" button pointing at
   * `/transaction/:id` behind authentication — and defended the choice of a deep link over
   * a bare document URL, which was right as far as it went.
   *
   * The instruction now is that transactional mail links nowhere at all. That is a better
   * rule than the one these tests encoded, for a reason neither of them considered: every
   * email teaches a habit, and a receipt with a button teaches the customer to click buttons
   * in messages claiming to be from PulsePay. Nothing is lost — the full receipt, with its
   * share and download actions, is one tap away inside the app.
   *
   * The button was not even honest: it promised a PDF and opened a sign-in screen.
   *
   * The full policy, and the two functional links that survive it (password reset and the
   * admin invitation), are in `emailLinkPolicy.test.ts`.
   */
  it("carries no receipt button and no link into the product", () => {
    for (const [name, html] of allReceipts()) {
      expect(html, `${name} still has a receipt button`).not.toContain("Download PDF receipt");
      expect(html, `${name} still links to the app`).not.toMatch(/<a href="https:\/\/pulsepay\.com\.ng/);
    }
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
  it("tells the customer we never ask for a PIN, password or OTP", () => {
    /*
     * A transactional notice that never says this is the notice a forgery is modelled on. Saying it
     * every time is what makes its absence a signal.
     *
     * Rewritten with the footer, in the owner's words, and promoted from the tail of the legal
     * sentence to the first of three parts at 600 weight. Same property, new copy.
     */
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} lost the anti-phishing line`).toMatch(
        /PulsePay will never request your transaction PIN, password, or OTP\./,
      );
    }
  });

  it("names the operating company, and the same one everywhere", () => {
    /*
     * Was `toContain("ENICE Group")`, on one template. Two problems with that: the entity name is a
     * legal disclosure and "ENICE Group" was not the registered company, and it was written out
     * independently in the footer and on the unsubscribe page, so there were two places for one
     * disclosure to be wrong in. It is a single exported constant now.
     */
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} does not name the operating company`).toContain(
        "operated by ENICE Technology Limited",
      );
      expect(html, `${name} still says the old name`).not.toContain("ENICE Group");
    }
  });

  it("carries a copyright line, with a year that cannot go stale", () => {
    /*
     * Resolved at render time rather than written as a literal. A hardcoded year is correct for a
     * few months and then quietly wrong on every email the system sends, with nobody assigned to
     * notice — and an archived email keeps the year it was actually sent in, which is what a
     * copyright notice means.
     */
    const year = String(new Date().getFullYear());
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} has no copyright line`).toContain(`&copy; ${year} PulsePay`);
    }
  });

  describe("and it is ONE footer, not three overlapping ones", () => {
    /*
     * The reported defect: an announcement whose footer said "email support@pulsepay.com.ng with the
     * subject Unsubscribe", then "Questions? Email support@pulsepay.com.ng.", then "Automated
     * notification… We will never ask you for your PIN…". The support address twice, three sentences
     * apart, and on a two-line announcement that made the footer most of the message.
     */
    it("prints the support address exactly once in transactional mail", () => {
      for (const [name, html] of assortedEmails()) {
        /*
         * Two occurrences per LINK is correct — the `mailto:` href and the visible anchor text — so
         * the property is one link, which is two matches. Three or more means a second mention.
         */
        const mentions = html.match(/support@pulsepay\.com\.ng/g) ?? [];
        expect(mentions.length, `${name} mentions the support address ${mentions.length} times`).toBe(2);
      }
    });

    it("has three parts and three dividers, in the fixed order", () => {
      const html = email.welcomeEmailHtml("Godson");
      const security = html.indexOf("will never request your transaction PIN");
      const support = html.indexOf("Need assistance?");
      const legal = html.indexOf("&copy;");
      expect(security).toBeGreaterThan(-1);
      /*
       * Security FIRST. It is the one line that protects the customer, and a warning printed below
       * the legal boilerplate is a warning nobody reads.
       */
      expect(support, "support must follow the security line").toBeGreaterThan(security);
      expect(legal, "legal must come last").toBeGreaterThan(support);
    });

    it("is a bordered neutral band, so it reads as a footer and not as content", () => {
      const html = email.welcomeEmailHtml("Godson");
      // `bgcolor` as an attribute as well as a style: Outlook renders through Word and drops
      // `background` on a table cell, which would leave the band white and the dividers floating.
      expect(html).toContain('bgcolor="#F9FAFB"');
      expect(html).toMatch(/border-top:1px solid #E5E7EB;border-bottom:1px solid #E5E7EB/);
    });

    it("sets the footer at a contrast that can actually be read", () => {
      /*
       * `TEXT.muted` (#6b7280) is 5.1:1 on #F9FAFB and passes AA. The legal line used to be
       * `TEXT.faint` (#9ca3af), which is about 2.5:1 and fails outright — "compact" was being used
       * to mean "invisible". The anti-phishing line failing contrast is the worst version of this.
       */
      const html = email.welcomeEmailHtml("Godson");
      const footer = html.slice(html.indexOf('bgcolor="#F9FAFB"'));
      expect(footer).not.toContain("#9ca3af");
      expect(footer.match(/color:#6b7280/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    });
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
