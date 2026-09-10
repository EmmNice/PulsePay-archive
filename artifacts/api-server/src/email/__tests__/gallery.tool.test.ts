/**
 * A TOOL, not a test: renders the email templates to disk so a human or an agent can LOOK at them.
 *
 * ## Why this exists
 *
 * The template suite has thousands of assertions and they are good at the things an assertion is
 * good at — this string is present, that colour is a token, this table has a `bgcolor` attribute.
 * They are blind to the thing the recipient actually experiences, which is the rendered page.
 *
 * Three real defects in this module were found by rendering and looking, and by nothing else:
 *
 *   1. `Date &amp; time` printed as literal `&amp;` in a details row — double-escaped. Every
 *      assertion about that row passed, because they all searched the escaped string.
 *   2. A 40px body gutter against a 24px masthead gutter, so the content was visibly inset from the
 *      brand bar above it. No token was wrong; the two correct tokens were the wrong pair.
 *   3. `&copy; 2026 PulsePay` printed as literal `&copy;` in the PLAIN-TEXT part, because
 *      `plainText.ts` had no entry for that entity. `&rsquo;` had the same gap in three templates.
 *
 * All three are invisible to source-level assertions and obvious in one glance at the output.
 *
 * ## Why it is shaped as a test file
 *
 * Because that is the one path in this repo that reliably executes TypeScript with the real module
 * graph. `email.ts` transitively reaches the database layer, so bundling it with esbuild for a
 * standalone script pulls a driver into a process that has no database; `tsx` and `vite-node` are
 * not installed. Vitest already resolves all of it, and adding a dependency to run a dev tool that
 * the existing runner can run is the wrong trade.
 *
 * It is INERT by default — `it.skipIf` means a normal `pnpm run verify` does not write files or cost
 * time. It only does work when asked:
 *
 *     EMAIL_GALLERY_OUT=/tmp/gallery npx vitest run src/email/__tests__/gallery.tool.test.ts
 *
 * Or via the wrapper, which also prints what to do next:  pnpm run email:gallery
 *
 * ## What it writes
 *
 * For each entry: `<name>.html` (what the client renders) and `<name>.txt` (the plain-text part,
 * which is the half no screenshot will ever show and where two of the three bugs above lived), plus
 * an `index.html` contact sheet that loads every template in an iframe so the whole set can be
 * screenshotted in one shot and compared at a glance.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const email = await import("../../email.js");
const { htmlToPlainText } = await import("../plainText.js");

const OUT = process.env.EMAIL_GALLERY_OUT;

/**
 * A representative spread, deliberately chosen rather than every one of the 46.
 *
 * The point is coverage of the SHAPES a template can take — every tone, the amount panel, a details
 * table, an OTP code block, a button, and both footer variants — because a layout bug lives in a
 * shape and not in a template. `broadcast` and `debit alert` are both here specifically because they
 * are the two footer variants: with an unsubscribe and without.
 */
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
    /*
     * ── THESE ARGUMENTS WERE WRONG, AND RENDERING IS WHAT SAID SO ────────────────
     *
     * The first version of this gallery called `otpEmailHtml("123456", "verify your email")` and
     * `accountLockedEmailHtml("Godson", "too many PIN attempts")`. Both typechecked as far as arity
     * allowed and both produced a page that was obviously broken the moment it was looked at: the
     * OTP panel displayed the words "verify your email" in 38px monospace where the code goes, under
     * a heading reading "Hi 123456", and the locked email printed "Locked Until: undefined".
     *
     * Worth keeping the note, because it is the argument for this tool in miniature. The signature
     * is `(firstName, code)`, not `(code, purpose)`, and a gallery with plausible-but-wrong data is
     * worse than no gallery: it certifies a template as fine while showing something no customer
     * would ever receive.
     */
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

/**
 * Placeholder text that means a template was handed the wrong data.
 *
 * `undefined` reaching a details row is the failure mode a gallery is most likely to introduce and
 * least likely to have noticed — it renders as a perfectly normal-looking row.
 */
const BROKEN_VALUE = /\bundefined\b|\bNaN\b|\bnull\b|\[object Object\]/;

/** A contact sheet, so the whole set is one screenshot instead of twelve. */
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
      /*
       * A template that throws or returns nothing would otherwise produce an empty file and a
       * screenshot of a blank page, which reads as "rendered fine" to anyone skimming the gallery.
       */
      expect(typeof html, `${name} did not return a string`).toBe("string");
      expect(html.length, `${name} rendered empty`).toBeGreaterThan(200);
      /*
       * Fails the gallery rather than producing a screenshot that looks fine to a skim. Checked on
       * the rendered VISIBLE text, because `null` appears legitimately inside style attributes and
       * the point is what a customer would read.
       */
      const visible = html.replace(/<[^>]+>/g, " ");
      const broken = visible.match(BROKEN_VALUE);
      expect(broken, `${name} renders a placeholder value: ${broken?.[0]}`).toBeNull();
      fs.writeFileSync(path.join(dir, `${name}.html`), html);
      fs.writeFileSync(path.join(dir, `${name}.txt`), htmlToPlainText(html));
      names.push(name);
    }

    fs.writeFileSync(path.join(dir, "index.html"), indexPage(names));

    /*
     * An undecoded entity in the plain-text part is the bug class this tool found twice, so it is
     * worth failing on rather than leaving to be spotted. Scoped to the text half: the HTML half is
     * SUPPOSED to contain entities.
     */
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
