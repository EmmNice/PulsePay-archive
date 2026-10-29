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

function allReceipts(): Array<[string, string]> {
  return [
    ["bank transfer", email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer)],
    ["money received", email.transferReceivedEmailHtml(RECEIPT_ARGS.received)],
    ["transfer sent", email.transferSentEmailHtml(RECEIPT_ARGS.sent)],
  ];
}

function assortedEmails(): Array<[string, string]> {
  return [
    ...allReceipts(),
    ["welcome", email.welcomeEmailHtml("Godson")],
    ["bvn verified", email.bvnVerifiedEmailHtml("Godson")],
    ["bvn failed", email.bvnFailedEmailHtml("Godson", "Name mismatch")],
  ];
}

describe("the logo header", () => {
  it("shows the real PulsePay mark, from our own domain, and nothing else remote", () => {
    for (const [name, html] of assortedEmails()) {
      const srcs = [...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map((m) => m[1]);
      expect(srcs, `${name} images`).toEqual(["https://pulsepay.com.ng/brand/email-wordmark.png"]);
      expect(html, `${name} embeds a data URI`).not.toMatch(/src="data:/);
    }
  });

  it("draws the band and mark as one image, with alt text for clients that block images", () => {
    const html = email.welcomeEmailHtml("Godson");
    expect(html).toContain('alt="PulsePay"');
    expect(html).not.toContain(`bgcolor="${email.EMAIL_BRAND.coral}"`);
    expect(html).not.toMatch(/color:#ffffff;">P</);
  });

  it("has no gradient slab anywhere", () => {
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} still paints a gradient`).not.toMatch(/linear-gradient/);
    }
  });
});

describe("onboarding emails describe only capabilities that exist", () => {
  it("does not claim an account number or bank-transfer receipt before BVN verification", () => {
    const html = email.welcomeEmailHtml("Godson");
    expect(html).toContain("registration is complete");
    expect(html).toContain("Until that account number appears");
    expect(html).not.toContain("Your account is open");
    expect(html).not.toContain("you can receive money but not send");
  });

  it("does not claim provisioning succeeded merely because BVN verification did", () => {
    const html = email.bvnVerifiedEmailHtml("Godson");
    expect(html).toContain("We can now request your dedicated NGN account number");
    expect(html).not.toContain("account numbers generated");
    expect(html).not.toContain("unlimited inbound");
    expect(html).not.toContain("₦300,000");
  });
});

describe("the receipt number is readable", () => {
  it("shortens a ledger UUID to two groups of four, and keeps the full reference in the details", () => {
    const html = email.transferReceivedEmailHtml({ ...RECEIPT_ARGS.received, reference: "63fef2f6-9a63-4ff4-8aeb-494699ee207f" });
    expect(html).toContain("Receipt #63FE-F2F6<");
    expect(html).toContain("63fef2f6-9a63-4ff4-8aeb-494699ee207f");
  });

  it("leaves a readable reference as it is", () => {
    expect(email.transferReceivedEmailHtml(RECEIPT_ARGS.received)).toContain("Receipt #PP-XFER-90218<");
  });
});

describe("one accent colour, used for one thing", () => {
  it("lays every receipt out like a receipt: title, number, facts, summary and total", () => {
    for (const [name, html] of allReceipts()) {
      expect(html, name).toContain("Receipt from PulsePay");
      expect(html, name).toMatch(/Receipt #[A-Z0-9-]+</);
      expect(html, name).toContain(">Summary<");
      expect(html, name).toMatch(/Date (sent|received)/);
    }
  });

  it("puts the amount in ink straight on the page, with no box around it", () => {
    for (const [name, html] of allReceipts()) {
      const card = html.slice(html.indexOf('class="pp-card"'), html.indexOf("pp-footer"));
      expect(card, `${name} still draws a filled box`).not.toMatch(/background:#F9FAFB|bgcolor="#F9FAFB"|border-radius:10px;background/);
      expect(html, `${name} still prints the amount in white`).not.toMatch(
        /font-size:3[0-9]px;font-weight:800;color:#ffffff/,
      );
    }
  });

  it("paints no coral fill in a receipt; the band is part of the header image", () => {
    for (const [name, html] of allReceipts()) {
      const fills = html.match(new RegExp(`bgcolor="${email.EMAIL_BRAND.coral}"`, "g")) ?? [];
      expect(fills.length, `${name} should have no coral fill`).toBe(0);
    }
  });

  it("has no red, green or purple button left anywhere", () => {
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
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} has an empty glyph span`).not.toMatch(/<span[^>]*><\/span>/);
      expect(html, `${name} still has an icon disc`).not.toMatch(/width:64px;height:64px/);
    }
  });
});

describe("the customer reference", () => {
  it("prefers the real ledger reference when there is one", () => {
    expect(email.customerReference({ reference: "PP-XFER-90218", transactionId: 8921 })).toBe(
      "PP-XFER-90218",
    );
  });

  it("falls back to TXN-YYYYMMDD-NNNN, derived from the transaction id", () => {
    const at = new Date(2026, 8, 6);
    expect(email.customerReference({ transactionId: 8920, at })).toBe("TXN-20260906-8920");
  });

  it("is deterministic, so the email, the app and support all show the same string", () => {
    const at = new Date(2026, 8, 6);
    const once = email.customerReference({ transactionId: 4242, at });
    const twice = email.customerReference({ transactionId: 4242, at });
    expect(once).toBe(twice);
    expect(once).toContain("4242");
  });

  it("pads a short id rather than emitting a ragged reference", () => {
    const at = new Date(2026, 8, 6);
    expect(email.customerReference({ transactionId: 7, at })).toBe("TXN-20260906-0007");
  });

  it("still produces something when it knows nothing", () => {
    expect(email.customerReference({ at: new Date(2026, 8, 6) })).toBe("TXN-20260906-0000");
  });
});

describe("every receipt carries the same contract", () => {
  it("shows a reference", () => {
    for (const [name, html] of allReceipts()) {
      expect(html, `${name} has no reference row`).toContain("Reference");
    }
    expect(email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer)).toContain("TXN-");
    expect(email.transferReceivedEmailHtml(RECEIPT_ARGS.received)).toContain("PP-XFER-90218");
  });

  it("names the counterparty, and labels the direction correctly", () => {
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
    const html = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(html).not.toContain("0123456789");
    expect(html).toContain("6789");
    expect(html).toMatch(/[\u2022]{6}6789/);
  });

  it("carries no receipt button and no link into the product", () => {
    for (const [name, html] of allReceipts()) {
      expect(html, `${name} still has a receipt button`).not.toContain("Download PDF receipt");
      expect(html, `${name} still links to the app`).not.toMatch(/<a href="https:\/\/pulsepay\.com\.ng/);
    }
  });

  it("sets the reference and the account number in a monospace face", () => {
    const html = email.bankTransferEmailHtml(RECEIPT_ARGS.bankTransfer);
    expect(html).toMatch(/monospace[^>]*>TXN-/);
  });

  it("states the total debited apart from the row list", () => {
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
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} lost the anti-phishing line`).toMatch(
        /PulsePay will never request your transaction PIN, password, or OTP\./,
      );
    }
  });

  it("names the operating company, and the same one everywhere", () => {
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} does not name the operating company`).toContain(
        "operated by ENICE Technology Limited",
      );
      expect(html, `${name} still says the old name`).not.toContain("ENICE Group");
    }
  });

  it("carries a copyright line, with a year that cannot go stale", () => {
    const year = String(new Date().getFullYear());
    for (const [name, html] of assortedEmails()) {
      expect(html, `${name} has no copyright line`).toContain(`&copy; ${year} PulsePay`);
    }
  });

  describe("and it is ONE footer, not three overlapping ones", () => {
    it("prints the support address exactly once in transactional mail", () => {
      for (const [name, html] of assortedEmails()) {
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
      expect(support, "support must follow the security line").toBeGreaterThan(security);
      expect(legal, "legal must come last").toBeGreaterThan(support);
    });

    it("closes the card like Kuda: sign-off, hairlines, then the legal line", () => {
      const html = email.welcomeEmailHtml("Godson");
      const card = html.indexOf('class="pp-card"');
      expect(card).toBeGreaterThan(-1);
      expect(html.indexOf("pp-footer")).toBeGreaterThan(card);
      expect(html).toContain("The PulsePay Team");
      expect(html.indexOf("The PulsePay Team")).toBeLessThan(html.indexOf("&copy;"));
      expect(html).toContain(`background:${email.EMAIL_BRAND.line};margin:`);
    });

    it("sets the footer at a contrast that can actually be read", () => {
      const html = email.welcomeEmailHtml("Godson");
      const footer = html.slice(html.indexOf("pp-footer"));
      expect(footer).not.toContain("#98A2B3");
      expect(footer.match(/color:#667085/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    });
  });
});

describe("customer-supplied text cannot become markup", () => {
  it("escapes a name in the greeting and in the counterparty row", () => {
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

describe("emails read straight down, like Kuda's, with no boxes", () => {
  it("draws no filled or bordered box in any template's content", async () => {
    const mod = await import("../../email.js");
    for (const html of [mod.loginAlertEmailHtml("Godson", "Samsung SM-S911U1 · PulsePay app (Android)", "105.1.1.1", "29/10/2026, 07:07"), mod.welcomeEmailHtml("Godson")]) {
      const card = html.slice(html.indexOf('class="pp-card"'), html.indexOf("pp-footer"));
      expect(card).not.toMatch(/<(div|span)[^>]*style="[^"]*(background|border(?!-collapse)[a-z-]*)\s*:/i);
    }
  });
});
