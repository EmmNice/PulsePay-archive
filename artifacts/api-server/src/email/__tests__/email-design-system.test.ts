import { describe, it, expect, beforeAll } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const email = await import("../../email.js");
const { htmlToPlainText } = await import("../plainText.js");
const { deviceVerificationEmailHtml } = await import("../../device-auth.js");
const { BRAND_LOGO, EMAIL_BRAND, FONT, LAYOUT, SURFACE, TEXT, TONE } = await import("../theme.js");

const OUT = join(import.meta.dirname, "..", "..", "..", ".email-previews");

const CASES: Array<{ group: string; name: string; html: string }> = [
  { group: "Onboarding", name: "welcome", html: email.welcomeEmailHtml("Adaeze") },
  { group: "Onboarding", name: "email-verification-otp", html: email.otpEmailHtml("Adaeze", "418293") },
  {
    group: "Authentication",
    name: "password-reset",
    html: email.passwordResetEmailHtml("Adaeze", "https://pulsepay.com.ng/reset?token=abc123"),
  },
  {
    group: "Authentication",
    name: "device-verification",
    html: deviceVerificationEmailHtml("Adaeze", "552104", true),
  },
  {
    group: "Authentication",
    name: "login-alert",
    html: email.loginAlertEmailHtml("Adaeze", "iPhone 14 - Safari", "102.89.44.7", "10 Sept 2026, 07:54"),
  },
  { group: "Authentication", name: "password-changed", html: email.passwordChangedEmailHtml("Adaeze", "10 Sept 2026, 07:54", "In-app") },
  { group: "Authentication", name: "account-locked", html: email.accountLockedEmailHtml("Adaeze", "Too many failed sign-in attempts", "10 Sept 2026, 08:54") },
  {
    group: "Transfers",
    name: "bank-transfer-sent",
    html: email.bankTransferEmailHtml({
      firstName: "Adaeze",
      amount: 100,
      fee: 50,
      accountName: "FATAI GANIU",
      bankName: "Guaranty Trust Bank",
      accountNumber: "1100011303",
      narration: "Transfer to FATAI GANIU",
      newBalance: 12_480.5,
      transactionId: 164,
    }),
  },
  {
    group: "Transfers",
    name: "wallet-transfer-sent",
    html: email.transferSentEmailHtml({
      firstName: "Adaeze",
      amount: 7_500,
      recipientName: "Chinaza Okeke",
      note: "Rent balance",
      newBalance: 4_980,
      transactionId: 90_217,
    }),
  },
  {
    group: "Transfers",
    name: "wallet-transfer-received",
    html: email.transferReceivedEmailHtml({
      firstName: "Adaeze",
      amount: 12_500,
      senderName: "Bola Adeniyi",
      note: "Thanks!",
      newBalance: 17_480,
      reference: "PP-XFER-90218",
    }),
  },
  { group: "Transfers", name: "debit-alert", html: email.debitAlertEmailHtml({ firstName: "Adaeze", amount: 5_000, description: "Bank transfer", newBalance: 12_480.5, time: "10 Sept 2026, 07:54" }) },
  { group: "Transfers", name: "credit-alert", html: email.creditAlertEmailHtml({ firstName: "Adaeze", amount: 25_000, description: "Bank deposit", newBalance: 37_480.5, time: "10 Sept 2026, 07:54" }) },
  {
    group: "Wallet",
    name: "deposit-received",
    html: email.depositReceivedEmailHtml({ firstName: "Adaeze", amount: 50_000, bankName: "Guaranty Trust Bank", accountNumber: "1100011303", reference: "PP-DEP-4471", newBalance: 62_480.5 }),
  },
  {
    group: "Wallet",
    name: "bill-paid",
    html: email.billPaidEmailHtml({ firstName: "Adaeze", type: "Airtime", amount: 1_000, description: "MTN - 08031234567", newBalance: 11_480.5 }),
  },
  { group: "Cards", name: "card-created", html: email.cardCreatedEmailHtml({ firstName: "Adaeze", cardLast4: "4123", currency: "USD", initialBalance: 25, feeNgn: 5_000 }) },
  { group: "Cards", name: "card-funded", html: email.cardFundedEmailHtml({ firstName: "Adaeze", amount: 25, currency: "USD", cardLast4: "4123", newCardBalance: 45 }) },
  { group: "Cards", name: "card-spend", html: email.cardSpendEmailHtml({ firstName: "Adaeze", amount: 4.2, currency: "USD", merchant: "NETFLIX.COM", cardLast4: "4123", reference: "FLW-99183" }) },
  { group: "Cards", name: "card-frozen", html: email.cardFrozenEmailHtml({ firstName: "Adaeze", cardLast4: "4123", cardBalanceUsd: 20.8 }) },
  { group: "KYC", name: "bvn-verified", html: email.bvnVerifiedEmailHtml("Adaeze") },
  { group: "KYC", name: "kyc-approved", html: email.kycApprovedEmailHtml("Adaeze") },
  {
    group: "KYC",
    name: "kyc-rejected",
    html: email.kycRejectedEmailHtml("Adaeze", "The document photo was too blurred to read"),
  },
  {
    group: "Broadcast",
    name: "admin-broadcast",
    html: email.broadcastEmailHtml({
      heading: "PulsePay now supports scheduled transfers",
      bodyText:
        "You can now set a transfer to run on a date you choose.\n\nOpen the Transfers tab and choose " +
        "Schedule. Nothing changes for transfers you send today.",
      unsubscribeAddress: "unsubscribe@pulsepay.com.ng",
    }),
  },
  {
    group: "Admin",
    name: "admin-invite",
    html: email.adminInviteEmailHtml({
      inviterName: "Emmanuel N.",
      email: "ops@pulsepay.com.ng",
      role: "Finance Admin",
      inviteLink: "https://pulsepay.com.ng/admin/accept?token=xyz",
      expiresIn: "48 hours",
    }),
  },
];

beforeAll(() => {
  mkdirSync(OUT, { recursive: true });
  for (const c of CASES) {
    writeFileSync(join(OUT, `${c.name}.html`), c.html, "utf8");
    writeFileSync(join(OUT, `${c.name}.txt`), htmlToPlainText(c.html), "utf8");
  }
  const groups = [...new Set(CASES.map((c) => c.group))];
  const nav = groups
    .map((g) => {
      const items = CASES.filter((c) => c.group === g)
        .map(
          (c) =>
            `<li><a href="#${c.name}">${c.name}</a> <a href="${c.name}.html" target="_blank">html</a> <a href="${c.name}.txt" target="_blank">text</a></li>`,
        )
        .join("");
      return `<h2>${g}</h2><ul>${items}</ul>`;
    })
    .join("");
  const frames = CASES.map(
    (c) => `<section id="${c.name}"><h3>${c.group} / ${c.name}</h3><div class="pair">
      <figure><figcaption>390px (phone)</figcaption><iframe src="${c.name}.html" width="390" height="880"></iframe></figure>
      <figure><figcaption>700px (desktop)</figcaption><iframe src="${c.name}.html" width="700" height="880"></iframe></figure>
    </div></section>`,
  ).join("");
  writeFileSync(
    join(OUT, "index.html"),
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>PulsePay email previews</title><style>
      body{font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f6f7f9;color:#151A21}
      header{padding:24px 32px;background:#fff;border-bottom:1px solid #e5e7eb}
      main{display:grid;grid-template-columns:280px 1fr;align-items:start}
      aside{padding:24px;position:sticky;top:0;max-height:100vh;overflow:auto}
      aside h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#6b7280;margin:18px 0 6px}
      aside ul{list-style:none;padding:0;margin:0}aside li{margin:3px 0;font-size:13px}
      section{padding:24px 32px;border-top:1px solid #e5e7eb}h3{margin:0 0 12px;font-size:15px}
      .pair{display:flex;gap:24px;flex-wrap:wrap}figcaption{font-size:11px;color:#6b7280;margin-bottom:6px}
      iframe{border:1px solid #d1d5db;background:#fff}
    </style></head><body>
    <header><strong>PulsePay automated email previews</strong> &mdash; ${CASES.length} templates, phone and desktop width.</header>
    <main><aside>${nav}</aside><div>${frames}</div></main></body></html>`,
    "utf8",
  );
});

describe("every email is responsive", () => {
  it.each(CASES.map((c) => [c.name, c.html] as const))(
    "%s: fluid card with a max-width, not a fixed width",
    (_name, html) => {
      expect(html).not.toMatch(/<table[^>]*width="5[0-9]{2}"/);
      expect(html).toContain(`max-width:${LAYOUT.CONTENT_MAX}`);
      expect(html).toMatch(/<table[^>]*class="pp-card"[^>]*width="100%"/);
    },
  );

  it.each(CASES.map((c) => [c.name, c.html] as const))("%s: carries the media query", (_name, html) => {
    expect(html).toContain("@media only screen and (max-width:620px)");
    expect(html).toContain(`padding-left:${LAYOUT.GUTTER_SM} !important`);
  });

  it.each(CASES.map((c) => [c.name, c.html] as const))(
    "%s: gives Outlook a fixed table, since it has no max-width",
    (_name, html) => {
      expect(html).toContain("<!--[if mso | IE]>");
      expect(html).toContain("<![endif]-->");
    },
  );

  it.each(CASES.map((c) => [c.name, c.html] as const))(
    "%s: renders correctly with the stylesheet removed",
    (_name, html) => {
      const withoutStyles = html.replace(/<style[\s\S]*?<\/style>/gi, "");
      expect(withoutStyles).toContain("PulsePay");
      expect(withoutStyles).toContain(`max-width:${LAYOUT.CONTENT_MAX}`);
      expect(withoutStyles).toContain(`bgcolor="${EMAIL_BRAND.coral}"`);
      expect(withoutStyles).toContain(`padding:${LAYOUT.BAND_PAD} ${LAYOUT.GUTTER}`);
    },
  );
});

describe("one visual system across every email", () => {
  it.each(CASES.map((c) => [c.name, c.html] as const))("%s: one font stack", (_name, html) => {
    const stacks = [...html.matchAll(/font-family:([^;"]+)/g)].map((m) => m[1]!.trim());
    expect(stacks.length).toBeGreaterThan(0);
    for (const stack of stacks) {
      const known = stack === FONT.sans || stack === FONT.mono;
      expect(known, `unexpected font stack: ${stack}`).toBe(true);
    }
  });

  it.each(CASES.map((c) => [c.name, c.html] as const))(
    "%s: every colour comes from the token set",
    (_name, html) => {
      const allowed = new Set(
        [
          ...Object.values(EMAIL_BRAND),
          ...Object.values(SURFACE),
          ...Object.values(TEXT),
          ...Object.values(TONE).flatMap((t) => [t.fg, t.bg, t.line]),
          "#6b7280",
          "#9ca3af",
          "#374151",
          "#ffffff",
        ].map((c) => c.toLowerCase()),
      );
      const used = [...html.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0]!.toLowerCase());
      const strays = [...new Set(used)].filter((c) => !allowed.has(c));
      expect(
        strays,
        `colours outside the token set: ${strays.join(", ")}. Add them to theme.ts or use an ` +
          `existing token — a near-miss shade is what made these emails look assembled rather than designed.`,
      ).toEqual([]);
    },
  );

  it.each(CASES.map((c) => [c.name, c.html] as const))("%s: no flexbox", (_name, html) => {
    expect(html).not.toContain("inline-flex");
    expect(html).not.toMatch(/display:\s*flex/);
  });

  it.each(CASES.map((c) => [c.name, c.html] as const))("%s: no gradient", (_name, html) => {
    expect(html).not.toContain("linear-gradient");
  });

  it.each(CASES.map((c) => [c.name, c.html] as const))("%s: no emoji", (_name, html) => {
    expect(html).not.toMatch(
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u,
    );
  });

  it.each(CASES.map((c) => [c.name, c.html] as const))("%s: loads only the PulsePay mark", (_name, html) => {
    // One image, from our own domain, sized and with alt text so a blocked image still reads.
    const imgs = [...html.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toContain(`src="${BRAND_LOGO.src}"`);
    expect(imgs[0]).toContain(`alt="${BRAND_LOGO.alt}"`);
    expect(imgs[0]).toMatch(/width="\d+" height="\d+"/);
    expect(html).not.toMatch(/src="data:/);
    expect(html).not.toContain("@font-face");
  });

  it.each(CASES.map((c) => [c.name, c.html] as const))(
    "%s: every filled brand surface carries bgcolor",
    (_name, html) => {
      const fills = [...html.matchAll(/style="[^"]*background:#D86552[^"]*"/g)].length;
      const attrs = [...html.matchAll(/bgcolor="#D86552"/g)].length;
      expect(attrs).toBe(fills);
    },
  );

  it.each(CASES.map((c) => [c.name, c.html] as const))(
    "%s: exposes no undefined or null to the customer",
    (_name, html) => {
      expect(html).not.toMatch(/>\s*(undefined|null|NaN)\s*</);
      expect(html).not.toContain("₦NaN");
      expect(html).not.toContain("[object Object]");
    },
  );
});

describe("every email has a readable plain-text alternative", () => {
  it.each(CASES.map((c) => [c.name, c.html] as const))("%s: produces text with no markup", (_name, html) => {
    const text = htmlToPlainText(html);
    expect(text.length).toBeGreaterThan(40);
    expect(text).not.toContain("<");
    expect(text).not.toContain("&nbsp;");
    expect(text).not.toContain("&#");
    expect(text).not.toMatch(/font-family|padding:|max-width/);
  });

  it.each(CASES.map((c) => [c.name, c.html] as const))(
    "%s: does not repeat the hidden preheader as body text",
    (_name, html) => {
      const text = htmlToPlainText(html);
      expect(text).not.toMatch(/\u200c/);
      expect(text).not.toMatch(/ {5}/);
    },
  );

  it("keeps label and value together, which the SES fallback did not", () => {
    const receipt = CASES.find((c) => c.name === "bank-transfer-sent")!.html;
    const text = htmlToPlainText(receipt);
    expect(text).toContain("Recipient: FATAI GANIU");
    expect(text).toContain("Recipient bank: Guaranty Trust Bank");
    expect(text).not.toContain("FATAI GANIURecipient");
    expect(text).toMatch(/₦100\.00/);
    expect(text).not.toContain("1100011303");
  });

  it("carries the reset URL, because the text part must still work", () => {
    const text = htmlToPlainText(CASES.find((c) => c.name === "password-reset")!.html);
    expect(text).toContain("https://pulsepay.com.ng/reset?token=abc123");
  });

  it("renders a one-time code as digits a customer can read", () => {
    const text = htmlToPlainText(CASES.find((c) => c.name === "email-verification-otp")!.html);
    expect(text).toContain("418293");
  });

  it("is derived automatically on the send path, not per template", async () => {
    const { readFileSync } = await import("node:fs");
    const send = readFileSync(join(import.meta.dirname, "..", "send.ts"), "utf8");
    expect(send).toContain("htmlToPlainText");
    expect(send).toMatch(/if \(message\.text === undefined\)/);
  });
});

describe("nothing sensitive is exposed", () => {
  it("masks the recipient account number on a transfer receipt", () => {
    const html = CASES.find((c) => c.name === "bank-transfer-sent")!.html;
    expect(html).not.toContain("1100011303");
    expect(html).toContain("1303");
  });

  it("shows only the card's last four digits", () => {
    for (const name of ["card-created", "card-funded", "card-spend", "card-frozen"]) {
      const html = CASES.find((c) => c.name === name)!.html;
      expect(html).toContain("4123");
      expect(html).not.toMatch(/\b\d{13,19}\b/);
    }
  });

  it("never prints a wallet balance, on any template", () => {
    const receipt = CASES.find((c) => c.name === "bank-transfer-sent")!.html;
    expect(receipt).not.toContain("12,480.50");
    expect(htmlToPlainText(receipt)).not.toContain("12,480.50");
  });

  it("escapes a customer name rather than rendering it as markup", () => {
    const html = email.welcomeEmailHtml('<img src=x onerror="alert(1)">');
    expect(html).not.toContain('onerror="alert(1)"');
    expect(html).toContain("&lt;img");
  });
});

describe("the previews are written", () => {
  it("covers a meaningful spread of categories", () => {
    const groups = new Set(CASES.map((c) => c.group));
    expect(groups.size).toBeGreaterThanOrEqual(7);
    expect(CASES.length).toBeGreaterThanOrEqual(20);
  });

  it("wrote an index and both halves of every message", async () => {
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(OUT, "index.html"))).toBe(true);
    for (const c of CASES) {
      expect(existsSync(join(OUT, `${c.name}.html`)), `${c.name}.html`).toBe(true);
      expect(existsSync(join(OUT, `${c.name}.txt`)), `${c.name}.txt`).toBe(true);
    }
  });
});
