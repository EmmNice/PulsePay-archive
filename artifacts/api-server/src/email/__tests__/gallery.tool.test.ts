import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const email = await import("../../email.js");
const { htmlToPlainText } = await import("../plainText.js");

const OUT = process.env.EMAIL_GALLERY_OUT;

function gallery(): Array<[string, string]> {
  return [
    ["01-broadcast-with-unsubscribe", email.broadcastEmailHtml({
      heading: "Welcome",
      bodyText: "We are just running some test to see how it will show...",
      unsubscribeAddress: "support@pulsepay.com.ng",
    })],
    ["02-debit-alert", email.debitAlertEmailHtml({
      firstName: "Ada", amount: 5_000, description: "Transfer", newBalance: 12_000,
    })],
    ["03-credit-alert", email.creditAlertEmailHtml({
      firstName: "Ada", amount: 137.42, description: "Inbound transfer", newBalance: 12_137.42,
    })],
    ["04-bank-transfer-receipt", email.bankTransferEmailHtml({
      firstName: "Godson", amount: 45_000, fee: 25, accountName: "Chinaza Blessing Okeke",
      bankName: "Guaranty Trust Bank", accountNumber: "0123456789", narration: "Rent balance",
      newBalance: 128_450.75, transactionId: 8920,
    })],
    ["05-otp", email.otpEmailHtml("Godson", "123456")],
    ["06-welcome", email.welcomeEmailHtml("Godson")],
    ["07-password-reset", email.passwordResetEmailHtml("Godson", "https://pulsepay.com.ng/reset?t=x")],
    ["08-account-locked", email.accountLockedEmailHtml(
      "Godson", "too many PIN attempts", "11 Sept 2026, 09:15",
    )],
    ["09-kyc-approved", email.kycApprovedEmailHtml("Godson")],
    ["10-bvn-failed", email.bvnFailedEmailHtml("Godson", "Name mismatch")],
    ["11-card-spend", email.cardSpendEmailHtml({
      firstName: "Godson", amount: 24.99, currency: "USD", merchant: "Spotify",
      cardLast4: "4821", reference: "PP-CARD-40192",
    })],
    ["13-statement-delivery", email.statementDeliveryEmailHtml({
      customerName: "Godson", periodLabel: "August 2026", accountNumber: "0123456789",
    })],
    ["12-large-tx-alert", email.largeTxAlertEmailHtml({
      firstName: "Godson", amount: 500_000, type: "debit", description: "Bank transfer",
      newBalance: 12_000,
    })],
  ];
}

const BROKEN_VALUE = /\bundefined\b|\bNaN\b|\bnull\b|\[object Object\]/;

function indexPage(names: string[]): string {
  const cards = names
    .map(
      (n) => `  <figure>
    <figcaption>${n}</figcaption>
    <iframe src="./${n}.html" loading="eager"></iframe>
  </figure>`,
    )
    .join("\n");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>PulsePay email gallery</title>
<style>
  body { margin:0; padding:24px; background:#111827; font-family:system-ui,sans-serif; }
  h1 { color:#f9fafb; font-size:16px; margin:0 0 20px; }
  .grid { display:flex; flex-wrap:wrap; gap:20px; align-items:flex-start; }
  figure { margin:0; background:#fff; border-radius:8px; overflow:hidden; width:390px; }
  figcaption { font:600 12px system-ui; padding:8px 10px; background:#374151; color:#f9fafb; }
  /* Tall enough that a footer is never the thing cut off — that is what is under review. */
  iframe { width:390px; height:1100px; border:0; display:block; }
</style></head>
<body><h1>PulsePay email gallery &mdash; ${names.length} templates at 390px</h1>
<div class="grid">
${cards}
</div></body></html>`;
}

describe("email gallery (tool)", () => {
  it.skipIf(!OUT)("writes every template as HTML and plain text", () => {
    const dir = OUT!;
    fs.mkdirSync(dir, { recursive: true });

    const entries = gallery();
    const names: string[] = [];

    for (const [name, html] of entries) {
      expect(typeof html, `${name} did not return a string`).toBe("string");
      expect(html.length, `${name} rendered empty`).toBeGreaterThan(200);
      const visible = html.replace(/<[^>]+>/g, " ");
      const broken = visible.match(BROKEN_VALUE);
      expect(broken, `${name} renders a placeholder value: ${broken?.[0]}`).toBeNull();
      fs.writeFileSync(path.join(dir, `${name}.html`), html);
      fs.writeFileSync(path.join(dir, `${name}.txt`), htmlToPlainText(html));
      names.push(name);
    }

    fs.writeFileSync(path.join(dir, "index.html"), indexPage(names));

    for (const name of names) {
      const text = fs.readFileSync(path.join(dir, `${name}.txt`), "utf8");
      const leftover = text.match(/&[a-zA-Z]+;|&#\d+;/g) ?? [];
      expect(leftover, `${name}.txt has undecoded HTML entities: ${leftover.join(", ")}`).toEqual([]);
    }

    console.log(
      `\nWrote ${names.length} templates + index.html to ${dir}\n` +
        `Next: open ${path.join(dir, "index.html")} in a headless browser and LOOK at it.\n` +
        `Read the .txt files too — a screenshot cannot show the plain-text part.\n`,
    );
  });
});
