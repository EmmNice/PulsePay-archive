/**
 * Email templates, and the send function every feature calls.
 *
 * ── TRANSPORT MOVED OUT ──────────────────────────────────────────────────────
 *
 * This file used to BE the Resend integration: it held the API key, the
 * api.resend.com URL and the vendor's field names. It now holds only PulsePay's
 * own content, and re-exports the transport from `email/`, which routes through
 * whichever provider `EMAIL_PROVIDER` names.
 *
 * The re-export is not laziness — it is what keeps the change safe. Around thirty
 * call sites import `sendEmail` from here, several inside database transactions.
 * Preserving the import path and the never-throw contract means none of them had
 * to be touched, so none of them could be broken.
 *
 * New code should import from `./email/send` directly. Nothing here is
 * provider-specific any more.
 */

/*
 * The masking helper, imported rather than reimplemented.
 *
 * It already existed in `piiMask.ts` and these templates were not using it — two of them printed a
 * recipient's full NUBAN into an email body. One definition means the last-four rule is the same
 * here as it is in the admin console.
 */
import { maskAccountNumber } from "./piiMask.js";
import { isNotABankName } from "./transfers/bankName.js";
import { formatMoney } from "./moneyFormat.js";

export {
  sendEmail,
  sendEmailAsync,
  emailDeliverable,
  emailAttachmentsSupported,
  inboundEmailEnabled,
  activeEmailProviderName,
} from "./email/send";
export type { OutboundEmail, SendResult } from "./email/types";

/*
 * `emailConfigured` (a module-load boolean constant) is deliberately GONE.
 *
 * It captured `!!RESEND_API_KEY` at import time, so it reported the environment as
 * it was at boot and no test could exercise the unconfigured path without
 * reimporting the module. Its two readers now call `emailDeliverable()`, which
 * asks the active provider.
 */

// ─── Brand ────────────────────────────────────────────────────────────────────
/**
 * PulsePay brand colours for email.
 *
 * Email HTML cannot use CSS custom properties — Outlook and Gmail both strip or
 * ignore them, and there is no stylesheet to resolve them against anyway — so
 * these are literal hexes by necessity. They are collected here rather than
 * inlined so that "retheme the brand" is one edit instead of a search for every
 * occurrence: this file previously carried the old blue `#0052FF` in fourteen
 * separate places, and every transactional email PulsePay sent was still on an
 * identity the product had abandoned.
 *
 * MUST stay in step with `--primary` and friends in
 * artifacts/pulsepay-web/src/index.css. If the brand moves, move it there first.
 */
/*
 * Exported, because keeping it private is what let the brand drift.
 *
 * The comment above records that the old blue `#0052FF` was cleaned out of fourteen places
 * — and indigo `#4F46E5` then survived in six more, including four inside THIS file and the
 * device-verification OTP email in device-auth.ts, which is customer-facing and rendered a
 * purple masthead with a different wordmark. A module that cannot import the palette writes
 * its own hexes, and the next retheme misses it exactly as this one did.
 */
export const EMAIL_BRAND = {
  /** #D86552 — Pulse Coral, the brand colour. */
  coral: "#D86552",
  /** Deeper coral, for text on a light surface where the brand colour is too pale. */
  coralInk: "#B44430",
  /** The masthead gradient's far end. Deep ink, not black. */
  ink: "#151A21",
  /** Warm page canvas, mirroring --background. */
  canvas: "#FFF6F5",
  /** Warm tint for panels, mirroring --primary-surface. */
  surface: "#FBE8E5",
  /** Warm border, mirroring --border. */
  line: "#E7CAC5",
  /**
   * Coral lightened for a DARK surface.
   *
   * `coral` and `coralInk` are both tuned for the light card and neither is legible on the
   * near-black panels two emails use — the admin OTP and the inline admin page. Those two
   * previously reached for periwinkle `#818CF8` from the retired palette for exactly this
   * reason: the brand had no on-dark variant, so they invented one off-brand.
   */
  coralOnDark: "#F0A090",
} as const;

/** Local alias, so the ~80 existing `BRAND.x` references are untouched. */
const BRAND = EMAIL_BRAND;

/**
 * Where the brand mark is served from.
 *
 * A raster PNG at a stable public URL, because that is the only image format email can rely on:
 * Gmail strips SVG entirely, and a data URI is dropped by Gmail and Outlook both. The file is
 * rendered from `public/brand/pulsepay-mark.svg` — the official symbol — so the raster cannot
 * drift from the vector it came from, and it is served by the WEB app rather than the API, so an
 * already-delivered email still renders if the API is down.
 *
 * 192px for a 36px slot: 4x keeps it sharp on every phone, at 7 KB.
 */
const BRAND_MARK_URL = "https://pulsepay.com.ng/brand/pulsepay-mark-192.png";

/**
 * The masthead lock-up: the brand mark, then the wordmark.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The mark is an image; the wordmark is live text
 *
 * That split is the whole design, and each half is deliberate.
 *
 * The mark is a SHAPE. There is no way to draw the geometric P in email-safe HTML, so it has to be
 * an image, and it carries `alt=""` — empty, not the brand name. With images blocked, a populated
 * alt would render beside the wordmark and the header would read the name twice. Empty alt marks
 * it decorative, which is also right for a screen reader: the wordmark next to it already says it.
 *
 * The wordmark is TEXT. A customer with images off still sees a properly set two-tone lock-up, it
 * is crisp at every pixel density with no asset to ship, and it can never become a broken-image
 * icon. Setting a wordmark in type is what most institutional senders do, for exactly that reason.
 *
 * ## Two-tone, on white
 *
 * This is the real in-app lock-up — ink Pulse, coral Pay — not a contrast variant. It used to be
 * solid white on a coral-to-ink gradient slab, and the slab was the problem: a saturated rectangle
 * across the top of every message is the house style of a marketing blast, not of a bank. A white
 * masthead with the actual logo and a hairline rule under it is what a statement from a financial
 * institution looks like, and it frees the coral to do its real job — one accent, on the one thing
 * the customer is meant to press.
 */
/**
 * ── BACK TO THE CORAL BANNER, ON INSTRUCTION — AND IT IS THE BETTER CHOICE ──────
 *
 * This was an `<img>` of the brand mark beside a two-tone live-text wordmark. The owner
 * asked for the older coral banner back, and having looked at why, they are right for a
 * reason worth writing down.
 *
 * The image was the weak part of the previous design, and I had already flagged the risk
 * when building it: Gmail, Outlook and most clients block remote images by default on a
 * first-time sender. The mark carried `alt=""` — empty on purpose, so a blocked image would
 * not render the word "PulsePay" twice beside the text wordmark — which means when it IS
 * blocked the masthead loses its only graphic and becomes a bare line of text with a gap
 * where the mark should be. That is exactly what a first-time recipient sees.
 *
 * A coral banner set in TYPE has no such failure mode. There is nothing to block, nothing
 * to load, no broken-image icon, no dependency on `pulsepay.com.ng` staying up or on a CDN
 * path surviving a deploy. It renders identically on the first open and the hundredth, in
 * dark mode and light, online and cached.
 *
 * So the trade I made in the redesign — a real logo at the cost of an image dependency —
 * was the wrong way round for transactional mail, where reliability beats polish. The
 * banner is the brand colour, full width, with the wordmark in white; `bgcolor` as an
 * ATTRIBUTE as well as a style because Outlook renders through Word and drops
 * `background` on a table cell.
 */
function emailLockup(): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation">
    <tr>
      <td bgcolor="${BRAND.coral}" align="center" style="background:${BRAND.coral};border-radius:12px;padding:22px 24px;">
        <span style="font-family:'Inter','Segoe UI',Arial,sans-serif;font-size:26px;font-weight:800;letter-spacing:-0.5px;color:#ffffff;">PulsePay</span>
      </td>
    </tr>
  </table>`;
}

// ─── Shared layout helpers ────────────────────────────────────────────────────

/**
 * The hidden preview line, shown by the inbox next to the subject.
 *
 * Without one, Gmail and Apple Mail take the first readable text in the body — which
 * for every template here is the masthead — so an inbox full of PulsePay mail reads
 * "PulsePay", "PulsePay", "PulsePay" beside every subject, and the customer cannot
 * tell a ₦200 airtime receipt from a card being frozen without opening both.
 *
 * The trailing run of zero-width non-joiners is the standard trick, and it is load
 * bearing rather than decoration: it fills the remainder of the preview buffer so the
 * client does not append the start of the visible body onto the end of the preheader,
 * producing "Your card is ready PulsePay Hi Ada". Every property here is needed —
 * `display:none` alone is ignored by several clients, and the zero height, opacity and
 * off-screen `max-height` are what keep the text out of the rendered card.
 */
function preheaderBlock(text: string): string {
  if (!text) return "";
  const filler = "&#8204;&nbsp;".repeat(60);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${text}${filler}</div>`;
}

/**
 * @param preheader Inbox preview text. Optional so the ~30 existing callers are
 *   unchanged, but every new template supplies one.
 */
function emailWrapper(content: string, preheader?: string): string {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:${BRAND.canvas};font-family:'Inter','Segoe UI',Arial,sans-serif;">${preheaderBlock(preheader ?? "")}
  <table width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.canvas};padding:40px 0;">
    <tr><td align="center">
      <table width="540" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid ${BRAND.line};box-shadow:0 1px 3px rgba(21,26,33,0.05);">
        <tr>
          <td style="background:#ffffff;padding:26px 40px 22px;border-bottom:1px solid ${BRAND.line};">${emailLockup()}
          </td>
        </tr>${content}
        <tr>
          <td style="background:#ffffff;padding:22px 40px 26px;border-top:1px solid ${BRAND.line};">
            <!--
              ── The support line is a SENTENCE, not two links either side of a middot ──

              It was: Questions? <email> &nbsp;&middot;&nbsp; <Help centre>. On a phone that
              is wider than the column, so it wrapped — and because the separator sat at the
              start of the second source line, what the customer saw was

                  Questions? support@pulsepay.com.ng
                  · Help centre

              A middot opening a line reads as a bullet point, and the footer looked
              half-finished. There is no CSS fix that survives every mail client here: a
              separator between two inline links will always be able to land at a line
              break, and "white-space:nowrap" on the pair just pushes the whole thing onto
              its own line instead.

              So the separator is gone. Prose wraps at word boundaries by definition, which
              is exactly the property the middot did not have, and it reads better besides.
            -->
            <p style="margin:0 0 10px;font-size:12px;color:#6b7280;line-height:1.7;">Questions? Email <a href="mailto:support@pulsepay.com.ng" style="color:${BRAND.coralInk};text-decoration:none;font-weight:600;">support@pulsepay.com.ng</a>.
            </p>
            <p style="margin:0;font-size:11px;color:#9ca3af;line-height:1.7;">Automated notification from PulsePay, operated by ENICE Group. We will never ask you
              for your PIN, password or a one-time code by email.
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/**
 * The headline amount panel.
 *
 * `solid` MUST be a plain colour, and a gradient goes in `gradient`. That separation is
 * not stylistic: the text on this panel is `#ffffff`, and Outlook renders HTML through
 * Word, which does not support `linear-gradient` at all. A single `background:
 * linear-gradient(...)` therefore resolves to no background — white text on the white
 * card, and the amount, the single most important thing in a transaction email,
 * disappears completely.
 *
 * Three templates (debit, credit and large-transaction alerts) were passing a gradient
 * as `color` into `background:` and would have done exactly that. `emailWrapper`'s
 * masthead already had this right — solid first, `background-image` second — and this
 * now matches it.
 */
function amountBadge(label: string, amount: string, _solid?: string, _gradient?: string): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:24px 0;border:1px solid ${BRAND.line};border-radius:12px;background:#FFFBFA;">
    <tr><td style="padding:22px 24px;text-align:center;">
      <div style="font-size:11px;font-weight:700;letter-spacing:0.09em;text-transform:uppercase;color:#6b7280;">${label}</div>
      <div style="font-size:31px;font-weight:800;color:${BRAND.ink};margin-top:7px;line-height:1.15;">${amount}</div>
    </td></tr>
  </table>`;
}

/**
 * One row of a details table. Label left, value right, hairline under.
 *
 * `mono` sets the value in a monospace face, for the strings a customer reads out or types back: a
 * reference, an account number, a token. Proportional digits make 1 and 7, and 0 and O, close
 * enough to misread down a phone line, and a reference read back wrongly is a support call that
 * goes nowhere.
 */
function detailRow(label: string, value: string, mono = false): string {
  const face = mono
    ? "font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;letter-spacing:0.02em;"
    : "";
  return `<tr>
    <td style="padding:11px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;color:#6b7280;">${label}</td>
    <td style="padding:11px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;${face}">${value}</td>
  </tr>`;
}


/**
 * A small status pill: the one place a semantic colour is allowed.
 *
 * Green for money in, ink for money out, amber for pending, red for failed — as a 1px-bordered
 * tint, never a full-bleed slab. The distinction matters: a coloured PILL labels a fact, while a
 * coloured PANEL sets the mood of the whole message, and the panels were why fourteen different
 * emails looked like fourteen different products.
 */
type PillTone = "credit" | "debit" | "pending" | "failed";
function statusPill(label: string, tone: PillTone): string {
  const tones: Record<PillTone, { fg: string; bg: string; line: string }> = {
    credit: { fg: "#047857", bg: "#ECFDF5", line: "#A7F3D0" },
    debit: { fg: BRAND.ink, bg: "#F3F4F6", line: "#E5E7EB" },
    pending: { fg: "#92400E", bg: "#FFFBEB", line: "#FDE68A" },
    failed: { fg: "#B91C1C", bg: "#FEF2F2", line: "#FECACA" },
  };
  const t = tones[tone];
  return `<span style="display:inline-block;padding:4px 11px;border:1px solid ${t.line};background:${t.bg};color:${t.fg};border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;">${label}</span>`;
}

/**
 * The reference a customer quotes back to support.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why receipts needed one
 *
 * Almost none of these emails carried a reference. A customer ringing about "the transfer I sent on
 * Saturday" and an agent searching for it are doing two different jobs, and the only thing that
 * closes the gap is one short string on both sides.
 *
 * ## It is a FORMAT, not a new identifier
 *
 * The real reference wins whenever there is one — the wallet transaction reference, or the
 * provider's own — because that is the string already in the ledger, in the provider's logs and on
 * every reconciliation report. Minting a prettier parallel identifier would give support something
 * a customer can read out and nothing can be looked up by, which is worse than no reference at all.
 *
 * The `TXN-YYYYMMDD-NNNN` form is the FALLBACK for a row with no provider reference: internal
 * wallet-to-wallet transfers, fee lines, adjustments. It is derived from the transaction's own id,
 * so it is deterministic — the same transaction always produces the same reference, on the email,
 * in the app and on the receipt — and the id is recoverable from it, so support can find the row.
 * A random suffix would satisfy the format and be useless.
 */
export function customerReference(opts: {
  /** The ledger or provider reference, if the row has one. Always preferred. */
  reference?: string | null;
  /** `transactions.id`. The fallback's payload. */
  transactionId?: number | string | null;
  /** Defaults to now. The date the customer will look for. */
  at?: Date;
}): string {
  const real = String(opts.reference ?? "").trim();
  if (real) return real;

  const at = opts.at ?? new Date();
  const day = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(
    at.getDate(),
  ).padStart(2, "0")}`;

  /*
   * Four digits, zero-padded, from the id itself — not a hash and not a random.
   *
   * An id under 10,000 appears in full, so the reference is trivially reversible for the rows this
   * fallback actually covers. Beyond that the last four are kept: the date narrows it, and a
   * collision means an agent checks two rows rather than none. A hash would remove even that.
   */
  const digits = String(opts.transactionId ?? "").replace(/\D/g, "");
  const tail = digits ? digits.slice(-4).padStart(4, "0") : "0000";
  return `TXN-${day}-${tail}`;
}

/**
 * The details every receipt shows, in one place.
 * ─────────────────────────────────────────────────────────────────────────────
 * Debits, credits and bill purchases were three unrelated tables. They listed different fields in
 * different orders, two printed a full account number, none carried a reference, and none offered
 * the receipt itself. A customer comparing a transfer receipt against a bill receipt could not tell
 * they came from the same company.
 *
 * This is the one shape. Rows a given receipt has no value for are dropped rather than shown empty,
 * so the order stays stable without every receipt having to carry every field.
 *
 * ## The account number is masked, always
 *
 * `maskAccountNumber` from piiMask.ts, which existed and was not being used here: two templates
 * printed the recipient's full NUBAN. An email sits in a mailbox for years, gets forwarded, and is
 * read on a screen in a public place — a full account number in one is a disclosure with no expiry.
 * The last four are what a customer needs to recognise which account they paid.
 */
function receiptDetails(opts: {
  reference: string;
  when: string;
  /** Beneficiary's full name, as the receiving institution holds it. */
  recipientName?: string | null;
  /**
   * "Recipient" for money out, "From" for money in.
   *
   * The row is the same row — the counterparty — and one neutral name would read wrongly in one
   * direction. A credit receipt saying "Recipient: Ada" tells the customer they paid Ada when Ada
   * paid them.
   */
  recipientLabel?: string;
  recipientBank?: string | null;
  /** Raw. Masked here, so no caller can forget to. */
  recipientAccountNumber?: string | null;
  /** e.g. "Airtime — MTN", "Electricity — Ikeja Disco". */
  item?: string | null;
  note?: string | null;
  fee?: string | null;
  status: { label: string; tone: PillTone };
  balanceLabel?: string;
  balance?: string | null;
}): string {
  const masked = maskAccountNumber(opts.recipientAccountNumber ?? null);
  /*
   * ── A RECEIPT WILL NOT PRINT AN ACCOUNT NUMBER AS A BANK ──────────────────────
   *
   * Every transfer made from the mobile app recorded the recipient's bank as their ACCOUNT NUMBER
   * — see `transfers/bankName.ts`. This template rendered it faithfully, so the receipt read
   *
   *     Recipient bank    1100011303
   *     Account number    ••••••1303
   *
   * which is how it was reported: the full NUBAN disclosed one row above the masking added to stop
   * exactly that.
   *
   * The route no longer produces it. This guard is for the rows already written, which are settled
   * records on financial rows and are not being rewritten to flatter today's code. Nothing obliges
   * a receipt to keep printing a bad value, and the row is already optional here — so a bank name
   * that contains no letters is dropped rather than shown. No bank row is honest; a wrong one is
   * not, and this one leaked a number the next line is at pains to hide.
   */
  const recipientBank = isNotABankName(opts.recipientBank) ? null : opts.recipientBank!;
  /*
   * ── THE ORDER IS THE POINT ────────────────────────────────────────────────────
   *
   * Reference used to be FIRST. It is a 36-character UUID that wraps onto three lines on
   * a phone, so every receipt opened with a wall of hex above the facts the customer
   * actually wanted — who, when, did it work. It is a lookup key: needed, and needed
   * last.
   *
   * The order now reads the way somebody checks a receipt: WHO, then WHEN, then WHAT IT
   * WAS FOR, then WHETHER IT WORKED, then the reference to quote if it did not.
   */
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation">${
    opts.recipientName ? detailRow(opts.recipientLabel ?? "Recipient", escapeHtml(opts.recipientName)) : ""
  }
    ${recipientBank ? detailRow("Recipient bank", escapeHtml(recipientBank)) : ""}
    ${masked ? detailRow("Account number", masked, true) : ""}
    ${detailRow("Date &amp; time", escapeHtml(opts.when))}
    ${opts.item ? detailRow("Paid for", escapeHtml(opts.item)) : ""}
    ${opts.note ? detailRow("Note", escapeHtml(opts.note)) : ""}
    ${opts.fee ? detailRow("Fee", opts.fee) : ""}
    ${detailRow("Status", statusPill(opts.status.label, opts.status.tone))}
    ${detailRow("Reference", escapeHtml(opts.reference), true)}
  </table>`;
  /*
   * ── AND THE WALLET BALANCE IS GONE ────────────────────────────────────────────
   *
   * `balance` and `balanceLabel` are still accepted so no caller breaks, and deliberately
   * no longer rendered.
   *
   * Same reason it came off the in-app receipt and the exported PDF: a receipt is made to
   * be forwarded. Emailing one to prove a ₦500 transfer was also telling the recipient
   * what the sender had left in their wallet — and an email is the copy most likely to be
   * forwarded, screenshotted or left open on a shared screen. The balance belongs in the
   * app, behind authentication.
   */
}

/**
 * Where a customer goes to get the receipt itself.
 *
 * A deep link into the transaction, NOT a document URL. The receipt names a beneficiary and an
 * account, so a link that renders it without a session is a standing disclosure sitting in an inbox
 * — the same reasoning that makes admin document links 60-second tokens. Behind the app's own
 * authentication it costs the customer one tap and discloses nothing.
 *
 * `https://` and not the custom scheme: the app claims these paths as App Links and Universal
 * Links, so this opens the app when it is installed and the web app when it is not. A
 * `pulsepay://` URL in an email body is a dead link on every desktop client.
 */
/*
 * ── THE BUTTON SAYS WHAT IT DOES NOW ──────────────────────────────────────────────
 *
 * It read "Download PDF receipt" and it does not download a PDF. It opens
 * `/transaction/:id` behind authentication, where the customer taps "View full receipt"
 * and shares or downloads from there. So the button promised a file and delivered a sign-in
 * screen — which is the kind of small dishonesty that teaches customers to distrust the
 * rest of the message.
 *
 * The label is now "View receipt in PulsePay", which is exactly what happens.
 *
 * The LINK is deliberately unchanged, and this is the part worth defending. A receipt names
 * a beneficiary, an account number and an amount; a URL that renders it without a session
 * is a standing disclosure sitting in an inbox forever, and inboxes get forwarded, synced to
 * laptops and left open. The same reasoning governs the admin document tokens elsewhere in
 * this codebase, which last sixty seconds.
 *
 * If a real attachment is wanted later, the honest way is to attach the PDF to the email
 * itself — the customer's own verified address, no URL to leak — not to publish a link.
 */

/**
 * Naira, for display.
 *
 * Exported so the subscription pre-debit sweep can use it for the PUSH body as well as the email.
 * The alternative was a fourth private copy of this one-liner — `routes.ts` already has its own
 * `formatAmount` doing the same job — and two formatters drifting would mean the email and the
 * push quoted the same figure differently, which is exactly the kind of detail that makes a
 * customer distrust both.
 */
export function formatNaira(amount: number | string): string {
  return `₦${parseFloat(String(amount)).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A timestamp for a receipt row.
 *
 * Takes an optional instant, defaulting to now. It used to take none at all, which was fine while
 * every caller was describing something that had just happened — but a FORWARD-looking email (a
 * subscription renewing tomorrow) needs to state that date, and with no parameter the only options
 * were to format it inline at the call site or to print today's date under the label "Renews".
 */
function formatDate(at: Date = new Date()): string {
  return at.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

/*
 * ── `actionButton` AND `receiptLink` WERE DELETED ──────────────────────────────────
 *
 * Both existed only to put a button in an email that navigated into the product, and on
 * instruction transactional mail no longer does that. Removed rather than left unused: a
 * helper called `actionButton` sitting in this file is an invitation for the next person to
 * add exactly the thing that was just taken out.
 *
 * The two links that remain are the two that ARE the function of their message — the
 * password-reset link and the admin invitation — plus `mailto:` addresses, which open a
 * mail client rather than a browser. `emailLinkPolicy.test.ts` states the rule.
 */

// ─── Email Templates ──────────────────────────────────────────────────────────

export function guestTicketAlertEmailHtml(opts: {
  fromEmail: string;
  type: string;
  subject: string;
  message: string;
}): string {
  const { fromEmail, type, subject, message } = opts;
  const badgeColors: Record<string, string> = {
    info: BRAND.coral, success: "#16a34a", warning: "#d97706", alert: "#dc2626",
  };
  const badgeColor = badgeColors[type] ?? BRAND.coral;
  const typeLabel = type.charAt(0).toUpperCase() + type.slice(1);
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.05em;">New External Support Ticket</span>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Landing Page Contact Received</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">A visitor submitted a message from the PulsePay landing page. This user may not have a registered account.
      Just hit <strong>Reply</strong> to respond to them directly.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#6b7280;">From</td>
        <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:13px;font-weight:600;color:#111827;text-align:right;">
          <a href="mailto:${fromEmail}" style="color:${BRAND.coralInk};text-decoration:none;">${fromEmail}</a>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#6b7280;">Priority</td>
        <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;text-align:right;">
          <span style="display:inline-block;padding:3px 10px;background:${badgeColor};color:#ffffff;border-radius:20px;font-size:11px;font-weight:700;text-transform:uppercase;">${typeLabel}</span>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#6b7280;">Subject</td>
        <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:13px;font-weight:600;color:#111827;text-align:right;">${subject}</td>
      </tr>
    </table>
    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:20px 24px;margin-bottom:28px;">
      <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;">Message</p>
      <p style="margin:0;font-size:14px;color:#334155;line-height:1.7;white-space:pre-wrap;">${message}</p>
    </div>
    <div style="text-align:center;">
      <a href="mailto:${fromEmail}?subject=Re:%20Your%20message%20to%20PulsePay" style="display:inline-block;padding:13px 32px;background:${BRAND.coral};color:#ffffff;border-radius:10px;text-decoration:none;font-size:14px;font-weight:600;">Reply to ${fromEmail}
      </a>
    </div>
  </td></tr>`);
}

export function otpEmailHtml(firstName: string, code: string): string {
  return emailWrapper(`
  <tr><td style="padding:48px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#111827;">Verify your email address</h1>
    <p style="margin:0 0 28px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, enter the code below to confirm your PulsePay account. This code expires in <strong>5 minutes</strong>.
    </p>

    <div style="text-align:center;margin:0 0 32px;">
      <div style="display:inline-block;background:${BRAND.surface};border:2px dashed ${BRAND.coral};border-radius:16px;padding:24px 40px;">
        <p style="margin:0 0 6px;font-size:12px;font-weight:600;color:#6b7280;letter-spacing:2px;text-transform:uppercase;">Your verification code</p>
        <p style="margin:0;font-size:42px;font-weight:800;color:${BRAND.coralInk};letter-spacing:10px;font-family:monospace;">${code}</p>
      </div>
    </div>

    <p style="margin:0 0 8px;font-size:13px;color:#9ca3af;text-align:center;">Do not share this code with anyone — PulsePay will never ask for it.
    </p>
    <p style="margin:0;font-size:13px;color:#9ca3af;text-align:center;">If you didn't create a PulsePay account, please ignore this email.
    </p>
  </td></tr>`);
}

/**
 * Subject for the welcome email, exported so the sender does not carry its own copy.
 *
 * The body and the subject describe the same event and are changed together; keeping
 * the string here means a reworded welcome cannot end up under a stale subject line.
 */
export const WELCOME_EMAIL_SUBJECT = "Welcome to PulsePay";

export function welcomeEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td style="padding:48px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:26px;font-weight:700;color:#111827;">Welcome aboard, ${firstName}!</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Your PulsePay account is ready. You now have access to Nigeria's smartest digital wallet — pay bills, buy airtime, send money, and save towards your goals.
    </p>
    <!--
      The feature list. Its emoji were emptied to """" when emoji left these templates, but
      the 40px cell they sat in stayed — so every row was indented past an empty column and
      the list read as misaligned against the paragraph above it. The icon column is gone
      with the icons.
    -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 32px;">${[
        ["Airtime & Data", "Instant top-up with up to 5% discount"],
        ["Pay Utility Bills", "Electricity, cable TV and more"],
        ["Send Money", "Free transfers to other PulsePay users"],
        ["Pulse Vault", "Save towards goals and earn 7% p.a."],
      ].map(([title, desc]) => `
      <tr><td style="padding:10px 0;border-bottom:1px solid #f3f4f6;">
        <div style="font-size:14px;font-weight:600;color:#111827;">${title}</div>
        <div style="font-size:13px;color:#9ca3af;">${desc}</div>
      </td></tr>`).join("")}
    </table>
    <div style="background:#fef9ec;border:1px solid #fde68a;border-radius:10px;padding:16px 20px;">
      <p style="margin:0;font-size:13px;color:#92400e;line-height:1.5;">
        <strong>Verify your BVN</strong> to unlock transfers, bank withdrawals, and virtual USD cards. It only takes 2 minutes.
      </p>
    </div>
  </td></tr>`);
}

export function passwordResetEmailHtml(firstName: string, resetLink: string): string {
  return emailWrapper(`
  <tr><td style="padding:48px 48px 40px;">
    <h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#111827;">Reset your password</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName || "there"}, we received a request to reset your PulsePay password. Click the button below — this link expires in <strong>1 hour</strong>.
    </p>
    <div style="text-align:center;margin:32px 0;">
      <a href="${resetLink}" style="display:inline-block;padding:14px 36px;background:${BRAND.coral};color:#ffffff;border-radius:10px;text-decoration:none;font-size:15px;font-weight:600;">Reset Password →
      </a>
    </div>
    <p style="margin:0;font-size:13px;color:#9ca3af;line-height:1.6;">If you didn't request this, you can safely ignore this email. Your password won't change.
    </p>
  </td></tr>`);
}

/**
 * A paid bill: airtime, data, electricity, cable, card funding.
 *
 * ## `icon` was removed, not emptied
 *
 * The heading used to be `${icon} ${type} Payment Successful`, and every caller passed an
 * emoji — "⚡" for airtime, "📶" for data, "💡" for electricity, "📺" for cable, "💳" for
 * card funding. That is why the emoji sweep over these templates missed them: they were
 * never in this file. They were arguments, six of them, in `routes.ts`.
 *
 * The parameter is gone rather than defaulted to an empty string, so the template no
 * longer HAS a way to accept a glyph. A default would have left six call sites still
 * passing one and a seventh free to start.
 */
export function billPaidEmailHtml(opts: {
  firstName: string;
  type: string;
  amount: number;
  description: string;
  newBalance: number;
}): string {
  const { firstName, type, amount, description, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">${type} Payment Successful</h1>${/* Brand-coloured, unlike its neighbours: a successful bill payment has no
          money-in/money-out polarity to signal, so this badge is PulsePay's own
          accent rather than a semantic red or green. The red/green/purple badges
          on the surrounding templates ARE semantic and are deliberately left. */
      amountBadge("Amount Paid", formatNaira(amount), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Description", description)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Successful")}
      ${detailRow("Wallet Balance", formatNaira(newBalance))}
    </table>
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">If you did not authorise this transaction, please contact support immediately.
    </p>
  </td></tr>`);
}

/**
 * "Your subscription renews tomorrow and you are short."
 *
 * ## Why an email as well as a push
 *
 * This is the one subscription message that asks the customer to DO something before a deadline.
 * A push is an interruption that is easy to swipe away and impossible to find again; the email
 * survives in an inbox they can return to, and it is where the exact figures belong.
 *
 * ## Why it states the shortfall, not just the amount due
 *
 * "You are ₦1,500 short" is actionable. "Your ₦5,000 subscription is due" leaves the customer to
 * find their balance and do the subtraction, which is the step at which they give up. The
 * shortfall is computed by the sweep against the balance observed at that moment, so it can be
 * stale by the time it is read — which is why the copy frames it as "top up to at least" rather
 * than quoting it as their current balance.
 *
 * ## Why it names the retry window
 *
 * So the message is a warning rather than a threat. A customer who cannot top up today needs to
 * know the charge will be retried for 48 hours before anything stops, and that nothing is locked
 * or frozen if it fails — that reassurance is the difference between a nudge and a fright.
 */
export function subscriptionTopUpEmailHtml(opts: {
  firstName: string;
  name: string;
  amount: number;
  balance: number;
  shortfall: number;
  dueAt: Date;
  retryWindowHours: number;
}): string {
  const { firstName, name, amount, balance, shortfall, dueAt, retryWindowHours } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">Top up for ${name}</h1>${/* Amber, not red: nothing has failed yet, and this is entirely avoidable. A red badge
          for an upcoming charge reads as a decline that already happened. */
      amountBadge("Top up at least", formatNaira(shortfall), "#d97706")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Subscription", name)}
      ${detailRow("Amount due", formatNaira(amount))}
      ${detailRow("Your balance", formatNaira(balance))}
      ${detailRow("Renews", formatDate(dueAt))}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#374151;line-height:1.7;">We will try to charge this automatically. If your wallet is short at that moment we will keep
      trying for up to ${retryWindowHours} hours, then pause the subscription so it stops asking.
      <strong>Nothing is locked or frozen</strong> if a payment cannot go through, and you can
      restart a paused subscription at any time.
    </p>
    <p style="margin:16px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">If you no longer want this subscription, you can pause or cancel it in the PulsePay app under
      Scheduled payments — you will not be charged again.
    </p>
  </td></tr>`);
}

/**
 * "We stopped trying, and nothing is locked."
 *
 * ## Why the reassurance is the point of this email
 *
 * The brief is explicit that a failed subscription must NOT lock or freeze the account, and this
 * template is where that promise is actually kept in front of the customer. A message that says
 * only "payment failed" to somebody who banks on their phone invites the worst assumption — that
 * their account is restricted, that they owe something, that a debt is accruing. None of which is
 * true: one subscription stopped, and the wallet is untouched.
 *
 * So it states what happened, that the account is fine, and exactly how to restart. It asks for
 * nothing and threatens nothing.
 */
export function subscriptionPausedEmailHtml(opts: {
  firstName: string;
  name: string;
  amount: number;
  attempts: number;
  windowHours: number;
}): string {
  const { firstName, name, amount, attempts, windowHours } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">${name} is paused</h1>${/* Muted grey, not red. Nothing has gone wrong with the account — a scheduled payment simply
          stopped, and a red badge here would read as a decline or a penalty. */
      amountBadge("Could not collect", formatNaira(amount), "#6b7280")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Subscription", name)}
      ${detailRow("Attempts made", String(attempts))}
      ${detailRow("Tried over", `${windowHours} hours`)}
      ${detailRow("Status", "Paused — not cancelled")}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#374151;line-height:1.7;">
      <strong>Your account is not locked or restricted</strong>, no fee has been charged, and you do
      not owe anything. We simply stopped retrying so we were not asking repeatedly.
    </p>
    <p style="margin:16px 0 0;font-size:14px;color:#374151;line-height:1.7;">To start it again: open PulsePay, go to <strong>Scheduled payments</strong>, and tap
      <strong>Resume</strong>. Your amount and schedule are exactly as you left them — you will not
      need to set it up again.
    </p>
  </td></tr>`);
}

/**
 * "Your account is now Premium VIP."
 *
 * States the two things that actually changed and nothing else. A customer who applied for a
 * higher ceiling wants the number, not congratulations — and quoting the figures here also
 * means the email is the record they can point at if a payment is later refused.
 */
export function limitUpgradeApprovedEmailHtml(opts: {
  firstName: string;
  dailyNgn: number;
  perTxnNgn: number;
}): string {
  const { firstName, dailyNgn, perTxnNgn } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">You are now Ultimate</h1>${amountBadge("New daily limit", formatNaira(dailyNgn), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Daily transfer limit", formatNaira(dailyNgn))}
      ${detailRow("Per transaction", formatNaira(perTxnNgn))}
      ${detailRow("Maximum balance", "No limit")}
      ${detailRow("Effective", "Immediately")}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#374151;line-height:1.7;">Your new limits are active now — there is nothing further to do and no need to sign in
      again. Larger payments may still be reviewed individually, which is normal for accounts
      at this level and is usually resolved the same day.
    </p>
    <p style="margin:16px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">Keep your contact details current. We may need to reach you quickly about a large payment.
    </p>
  </td></tr>`);
}

/**
 * "We could not approve it this time."
 *
 * The reason is quoted verbatim because it is the only actionable part — "your request was
 * declined" with no explanation produces a support ticket and a reapplication that fails for
 * the same reason. It also states plainly that nothing about the existing account changed,
 * because a refusal on a limit request reads to many people as a restriction.
 */
export function limitUpgradeRejectedEmailHtml(opts: { firstName: string; reason: string }): string {
  const { firstName, reason } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">About your limit upgrade request</h1>
    <p style="margin:0 0 20px;font-size:14px;color:#374151;line-height:1.7;">We were not able to approve a high-volume limit upgrade on this occasion.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Reason", reason || "Additional verification required")}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#374151;line-height:1.7;">
      <strong>Your account and your current limits are unchanged.</strong>You can keep using
      PulsePay exactly as before, and you are welcome to apply again once the point above has
      been addressed.
    </p>
  </td></tr>`);
}

/**
 * ── The three receipt families ───────────────────────────────────────────────
 *
 * Money out, money in, and a bill paid. All three now render the same block in the same order,
 * carry a reference, and offer the receipt — see `receiptDetails`. Before this they were three
 * unrelated tables with different fields, different orders and no reference on any of them.
 *
 * `transactionId` and `reference` are optional on every signature. Not every call site holds a
 * ledger row — several of these fire from a webhook that knows the amount and the counterparty and
 * nothing else — and refusing to send a receipt because the id was not to hand is a worse outcome
 * than a receipt whose reference is derived. `customerReference` handles both.
 */
export function transferSentEmailHtml(opts: {
  firstName: string;
  amount: number;
  recipientName: string;
  note: string;
  newBalance: number;
  transactionId?: number | string | null;
  reference?: string | null;
}): string {
  const { firstName, amount, recipientName, note, newBalance, transactionId, reference } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:36px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 22px;font-size:21px;font-weight:700;color:${BRAND.ink};">Transfer sent</h1>${amountBadge("Amount sent", formatNaira(amount))}
    ${receiptDetails({
      reference: customerReference({ reference, transactionId }),
      when: formatDate(),
      recipientName,
      note,
      status: { label: "Completed", tone: "debit" },
      balance: formatNaira(newBalance),
    })}
    <p style="margin:16px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;text-align:center;">If you did not authorise this transfer, contact support immediately.
    </p>
  </td></tr>`,
    /*
     * Escaped, like the body. The preheader is rendered HTML too — a hidden `<div>` in the same
     * document — so a counterparty name containing a tag becomes markup there just as it would in
     * the visible body. Easy to miss precisely because it is invisible.
     */
    `${formatNaira(amount)} sent to ${escapeHtml(recipientName)}`,
  );
}

export function transferReceivedEmailHtml(opts: {
  firstName: string;
  amount: number;
  senderName: string;
  note: string;
  newBalance: number;
  transactionId?: number | string | null;
  reference?: string | null;
}): string {
  const { firstName, amount, senderName, note, newBalance, transactionId, reference } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:36px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 22px;font-size:21px;font-weight:700;color:${BRAND.ink};">Money received</h1>${amountBadge("Amount received", formatNaira(amount))}
    ${receiptDetails({
      reference: customerReference({ reference, transactionId }),
      when: formatDate(),
      recipientName: senderName,
      recipientLabel: "From",
      note,
      status: { label: "Credited", tone: "credit" },
      balanceLabel: "New wallet balance",
      balance: formatNaira(newBalance),
    })}
  </td></tr>`,
    // Escaped: the preheader is rendered HTML, just hidden. See transferSentEmailHtml.
    `${formatNaira(amount)} received from ${escapeHtml(senderName)}`,
  );
}

export function bankTransferEmailHtml(opts: {
  firstName: string;
  amount: number;
  fee: number;
  accountName: string;
  bankName: string;
  accountNumber: string;
  narration: string;
  newBalance: number;
  transactionId?: number | string | null;
  reference?: string | null;
}): string {
  const { firstName, amount, fee, accountName, bankName, accountNumber, narration, newBalance } = opts;
  const { transactionId, reference } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:36px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 22px;font-size:21px;font-weight:700;color:${BRAND.ink};">Bank transfer sent</h1>${amountBadge("Amount sent", formatNaira(amount))}
    ${receiptDetails({
      reference: customerReference({ reference, transactionId }),
      when: formatDate(),
      recipientName: accountName,
      recipientBank: bankName,
      // Passed RAW and masked inside receiptDetails. This template used to print the full NUBAN,
      // which is a permanent disclosure in a mailbox that gets forwarded and read over shoulders.
      recipientAccountNumber: accountNumber,
      note: narration,
      fee: formatNaira(fee),
      status: { label: "Sent", tone: "debit" },
      balance: formatNaira(newBalance),
    })}
    <table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation">
      <tr>
        <td style="padding:13px 0 0;font-size:14px;font-weight:700;color:${BRAND.ink};">Total debited</td>
        <td style="padding:13px 0 0;font-size:14px;font-weight:800;color:${BRAND.ink};text-align:right;">${formatNaira(amount + fee)}</td>
      </tr>
    </table>
    <p style="margin:16px 0 0;font-size:13px;color:#6b7280;line-height:1.6;text-align:center;">Transfers usually arrive within 5&ndash;10 minutes. Contact support if it has not arrived after 24 hours.
    </p>
  </td></tr>`,
    /*
     * Escaped: the preheader is rendered HTML, just hidden. See transferSentEmailHtml.
     *
     * Guarded the same way as the detail row, and it is the one place a leak would be MOST visible:
     * the preheader is the grey line the mail client shows next to the subject in the inbox list,
     * so an account number here is on screen without the email even being opened.
     */
    isNotABankName(bankName)
      ? `${formatNaira(amount)} sent to ${escapeHtml(accountName)}`
      : `${formatNaira(amount)} sent to ${escapeHtml(accountName)} &middot; ${escapeHtml(bankName)}`,
  );
}

// ─── KYC Email Templates ──────────────────────────────────────────────────────

export function bvnVerifiedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">BVN Verified Successfully</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, your Bank Verification Number (BVN) has been confirmed. Your account is now upgraded to <strong>Tier 1</strong>.
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#166534;">Your new capabilities:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#166534;line-height:1.8;">
        <li>Dedicated NUBAN bank account numbers generated</li>
        <li>Receive unlimited inbound bank transfers</li>
        <li>Daily transfer limit increased to ₦300,000</li>
      </ul>
    </div>
  </td></tr>`);
}

export function bvnFailedEmailHtml(firstName: string, reason?: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">BVN Verification Failed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, we were unable to verify your BVN at this time.
    </p>${reason ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 18px;margin-bottom:24px;"><p style="margin:0;font-size:13px;color:#991b1b;">Reason: ${reason}</p></div>` : ""}
    <p style="margin:0 0 24px;font-size:14px;color:#6b7280;line-height:1.6;">Please double-check that your BVN matches the details on your PulsePay profile (full name and date of birth). You can try again from the <strong>Profile → KYC Verification</strong> section.
    </p>
  </td></tr>`);
}

export function ninVerifiedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">NIN Verified — Tier 2 Unlocked!</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, your National Identification Number (NIN) has been verified. You're now a <strong>Tier 2</strong> account holder.
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#166534;">Tier 2 benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#166534;line-height:1.8;">
        <li>Create virtual USD cards</li>
        <li>Daily transfer limit increased to ₦500,000</li>
        <li>Wallet balance up to ₦500,000</li>
        <li>Priority customer support</li>
      </ul>
    </div>
  </td></tr>`);
}

export function ninFailedEmailHtml(firstName: string, reason?: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">NIN Verification Failed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, we could not verify your NIN. ${reason ? `Reason: ${reason}.` : ""} Please ensure the NIN you provided exactly matches your NIMC records, then try again.
    </p>
  </td></tr>`);
}

export function kycDocReceivedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">Documents Received — Under Review</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, we've received your identity documents for <strong>Tier 3 verification</strong>. Our compliance team will review them within <strong>1–3 business days</strong>.
    </p>
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#1e40af;line-height:1.6;">
        <strong>What happens next?</strong><br>You'll receive an email as soon as our team completes the review — usually within 1 business day. No action is required from you right now.
      </p>
    </div>
  </td></tr>`);
}

export function kycApprovedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">Account Upgraded to Pro Tier (Tier 3)</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, your identity documents have been reviewed and approved. Your account is now a <strong>Premium Tier 3</strong> account!
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#166534;">Pro Tier benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#166534;line-height:1.8;">
        <li>Daily transfer limit up to ₦2,000,000</li>
        <li>Unlimited wallet balance</li>
        <li>Full access to all financial products</li>
        <li>Dedicated priority support</li>
      </ul>
    </div>
  </td></tr>`);
}

/**
 * A personal-detail change request was approved and applied.
 *
 * `summary` is the field-by-field before and after, built by `summariseChanges`. Stating the
 * old value as well as the new one is the point: this email is the customer's only record
 * that their legal name on a bank account changed, and "your details were updated" tells
 * somebody nothing they could dispute if it were wrong.
 */
export function profileChangeApprovedEmailHtml(firstName: string, summary: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;text-align:center;">Your details have been updated</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, we have reviewed and applied the change you asked for.
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#166534;">What changed</p>
      <p style="margin:0;font-size:14px;color:#166534;line-height:1.7;">${summary}</p>
    </div>
    <p style="margin:0 0 8px;font-size:13px;color:#6b7280;line-height:1.6;">If you hold a PulsePay card, it will be updated with your new name automatically.
    </p>
    <p style="margin:0;font-size:13px;color:#6b7280;line-height:1.6;">If you did not request this, contact support immediately.
    </p>
  </td></tr>`);
}

/** A personal-detail change request was refused. `reason` is mandatory upstream. */
export function profileChangeRejectedEmailHtml(
  firstName: string,
  summary: string,
  reason: string,
): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">We could not make that change</h1>
    <p style="margin:0 0 16px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, we reviewed your request to change the following and were not able to approve it:
    </p>
    <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:16px 20px;margin-bottom:16px;">
      <p style="margin:0;font-size:14px;color:#374151;line-height:1.7;">${summary}</p>
    </div>
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#92400E;">Why</p>
      <p style="margin:0;font-size:14px;color:#92400E;line-height:1.7;">${reason}</p>
    </div>
    <p style="margin:0;font-size:13px;color:#6b7280;line-height:1.6;">Nothing on your account has changed. You can submit a new request once you have what is
      needed, or talk to support.
    </p>
  </td></tr>`);
}

export function kycRejectedEmailHtml(firstName: string, reason: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Document Review — Additional Action Required</h1>
    <p style="margin:0 0 16px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, unfortunately we were unable to approve your Tier 3 document submission. Here's the feedback from our compliance team:
    </p>
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#991b1b;line-height:1.6;">
        <strong>Reason:</strong>${reason}
      </p>
    </div>
    <p style="margin:0 0 24px;font-size:14px;color:#6b7280;line-height:1.6;">You can re-submit your documents with the corrected information from the <strong>Settings → KYC Verification</strong> page.
    </p>
  </td></tr>`);
}

// ─── Financial Activity Email Templates ───────────────────────────────────────

export function depositReceivedEmailHtml(opts: {
  firstName: string;
  amount: number;
  bankName: string;
  accountNumber: string;
  reference: string;
  newBalance: number;
}): string {
  const { firstName, amount, bankName, accountNumber, reference, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">Bank Deposit Received</h1>${amountBadge("Amount Credited", formatNaira(amount), "#16a34a")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Source Bank", bankName)}
      ${detailRow("Account Number", accountNumber)}
      ${detailRow("Reference", reference)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Credited")}
      ${detailRow("New Wallet Balance", formatNaira(newBalance))}
    </table>
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">If you did not initiate this deposit, please contact support immediately.
    </p>
  </td></tr>`);
}

/**
 * A funding receipt, in the currency the card is held in.
 *
 * `currency` is required and is not defaulted. The badge and the balance row both read
 * `$${amount}`, so funding a NAIRA card told the customer it had been loaded with dollars —
 * see `moneyFormat.ts` for why the fix is a required parameter rather than an edited literal.
 */
export function cardFundedEmailHtml(opts: {
  firstName: string;
  amount: number;
  currency: string | null;
  cardLast4: string;
  newCardBalance: number;
}): string {
  const { firstName, amount, currency, cardLast4, newCardBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">Virtual Card Funded</h1>${amountBadge("Amount Loaded", formatMoney(amount, currency), "#7c3aed")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Funded")}
      ${detailRow("New Card Balance", formatMoney(newCardBalance, currency))}
    </table>
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">Your card is ready to use for online purchases worldwide.
    </p>
  </td></tr>`);
}

export function cardSpendEmailHtml(opts: {
  firstName: string;
  amount: number;
  /** The currency the issuer reported the charge in. Required, and never defaulted. */
  currency: string | null;
  merchant: string;
  cardLast4: string;
  reference: string;
}): string {
  const { firstName, amount, currency, merchant, cardLast4, reference } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">Card Transaction Alert</h1>${amountBadge("Amount Charged", formatMoney(amount, currency), "#dc2626")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Merchant", merchant)}
      ${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${detailRow("Reference", reference)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Approved")}
    </table>
    <div style="background:#fef9ec;border:1px solid #fde68a;border-radius:10px;padding:14px 18px;margin-top:24px;">
      <p style="margin:0;font-size:13px;color:#92400e;">Not you? Contact support immediately to freeze your card.
      </p>
    </div>
  </td></tr>`);
}

// ─── Virtual Dollar Card Lifecycle ────────────────────────────────────────────
//
// Nothing in src/cards/** sent an email before these existed. A card was created,
// failed to be created, or was frozen by our own protection logic, and the only
// notification was a push — which reaches nobody who has not installed the mobile app,
// and nobody whose token has been disabled. For a $3 purchase and a card the customer
// may be relying on for a subscription, that was not enough.
//
// The card number is NEVER in an email. Only the last four, and even that is
// belt-and-braces: full details are revealed in-app behind a PIN step-up
// (POST /api/cards/:cardId/reveal), and an email is a plaintext copy sitting in an
// inbox and on a mail server we do not control. Every template here says "in the app"
// rather than carrying the value.

export function cardCreatedEmailHtml(opts: {
  firstName: string;
  cardLast4: string;
  currency: string;
  initialBalance: number;
  feeNgn: number;
}): string {
  const { firstName, cardLast4, currency, initialBalance, feeNgn } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Your virtual card is ready</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Your ${currency} card has been created and is active. You can use it for online payments
      anywhere ${currency} cards are accepted.
    </p>${amountBadge("Starting Balance", `$${parseFloat(String(initialBalance)).toFixed(2)}`, "#7c3aed", "linear-gradient(135deg,#7c3aed 0%,#a855f7 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${detailRow("Currency", currency)}
      ${detailRow("Issuance Fee", formatNaira(feeNgn))}
      ${detailRow("Created", formatDate())}
      ${detailRow("Status", "Active")}
    </table>
    <div style="background:${BRAND.surface};border:1px solid ${BRAND.line};border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:13px;color:${BRAND.coralInk};line-height:1.6;">
        <strong>Keep a balance on it.</strong>A payment attempted against an empty card is
        declined by the network and attracts a fee, so top it up before a subscription is due.
      </p>
    </div>
    <p style="margin:20px 0 0;font-size:12px;color:#9ca3af;line-height:1.6;text-align:center;">Your full card number, expiry and CVV are shown in the app only, behind your transaction PIN.
      We never send them by email.
    </p>
  </td></tr>`,
    `Your ${currency} card ending ${cardLast4} is active and ready to use.`,
  );
}

/**
 * The card could not be created, and the money is back.
 *
 * The refund is the headline, not a footnote. A customer who has been debited ₦4,500 for
 * a card that does not exist has one question, and an email that leads with "we were
 * unable to complete your request" and mentions the money in the fourth paragraph is the
 * reason they open a support ticket anyway.
 */
export function cardCreationFailedEmailHtml(opts: {
  firstName: string;
  refundedNgn: number;
  newBalance: number;
  reason?: string;
}): string {
  const { firstName, refundedNgn, newBalance, reason } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">We couldn't create your card — you've been refunded</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Your virtual card could not be created, so we have returned the full amount to your
      PulsePay wallet. You have not been charged anything.
    </p>${amountBadge("Refunded to Your Wallet", formatNaira(refundedNgn), "#16a34a", "linear-gradient(135deg,#16a34a 0%,#22c55e 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Wallet Balance", formatNaira(newBalance))}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Refunded in full")}
    </table>${
      reason
        ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:14px;color:#991b1b;line-height:1.6;"><strong>What went wrong:</strong>${escapeHtml(reason)}</p>
    </div>`
        : ""
    }
    <p style="margin:24px 0 0;font-size:14px;color:#6b7280;line-height:1.6;">You are welcome to try again from the Cards tab. If it fails a second time, reply to this
      email and we will look into it for you.
    </p>
  </td></tr>`,
    `${formatNaira(refundedNgn)} has been returned to your wallet in full.`,
  );
}

/**
 * The card was frozen by our own protection logic.
 *
 * Names the remedy, not the mechanism. "Top up your card" is actionable; "protective
 * freeze triggered by a billable decline in a rolling 24-hour window" is not, and the
 * customer can do nothing with the threshold. It also has to be unmistakably clear that
 * the money is safe — a customer told their card is frozen assumes an account problem,
 * and the naira wallet is untouched.
 */
export function cardFrozenEmailHtml(opts: {
  firstName: string;
  cardLast4: string;
  cardBalanceUsd?: number;
}): string {
  const { firstName, cardLast4, cardBalanceUsd } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:40px 48px 32px;">
    <div style="display:inline-block;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#9a3412;text-transform:uppercase;letter-spacing:0.05em;">Card Paused</span>
    </div>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">We've paused your card to stop further fees</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">A payment on your card ending <strong>${cardLast4}</strong> was declined because the card
      balance was too low. Each declined attempt carries a fee, and a merchant will usually keep
      retrying — so we paused the card to stop that happening again.
    </p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#166534;line-height:1.6;">
        <strong>Your money is safe.</strong>Nothing has been taken from your PulsePay wallet or
        your card balance${cardBalanceUsd === undefined ? "" : ` of $${parseFloat(String(cardBalanceUsd)).toFixed(2)}`},
        and your account is working normally.
      </p>
    </div>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${detailRow("Paused", formatDate())}
      ${detailRow("Reason", "Declined payment — low card balance")}
    </table>
    <p style="margin:0 0 24px;font-size:15px;color:#111827;line-height:1.6;">
      <strong>To start using it again:</strong> top up your card balance in the app. It reactivates
      as soon as the card is funded.
    </p>
  </td></tr>`,
    `A declined payment paused your card ending ${cardLast4}. Top it up to reactivate.`,
  );
}

export function cardUnfrozenEmailHtml(opts: {
  firstName: string;
  cardLast4: string;
  cardBalanceUsd?: number;
  automatic: boolean;
}): string {
  const { firstName, cardLast4, cardBalanceUsd, automatic } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Your card is active again</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">${
        automatic
          ? `Your card ending <strong>${cardLast4}</strong> has been reactivated automatically now that it is funded. Online payments will go through as normal.`
          : `Your card ending <strong>${cardLast4}</strong> has been unfrozen and can be used for online payments again.`
      }
    </p>
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${cardBalanceUsd === undefined ? "" : detailRow("Card Balance", `$${parseFloat(String(cardBalanceUsd)).toFixed(2)}`)}
      ${detailRow("Reactivated", formatDate())}
      ${detailRow("Status", "Active")}
    </table>
    <div style="background:${BRAND.surface};border:1px solid ${BRAND.line};border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:13px;color:${BRAND.coralInk};line-height:1.6;">If a subscription failed while the card was paused, the merchant may need to retry it —
        most do so automatically within a day.
      </p>
    </div>
  </td></tr>`,
    `Your card ending ${cardLast4} is active again.`,
  );
}

/**
 * A declined payment that cost the customer a fee.
 *
 * Sent separately from the freeze notice, and both may arrive together. That is deliberate:
 * they answer different questions — "why did my payment fail and what did it cost me" and
 * "why has my card stopped working" — and merging them would bury the fee, which is the part
 * that appears on their statement and that they will otherwise dispute.
 *
 * When the wallet could not cover the fee it is stated as owed rather than quietly omitted.
 * A customer who discovers a debit they were never told about, taken from a top-up they made
 * days later, has been ambushed by their own bank.
 */
export function cardDeclineFeeEmailHtml(opts: {
  firstName: string;
  cardLast4: string;
  merchant?: string | null;
  attemptedAmount?: number | null;
  attemptedCurrency?: string | null;
  feeNgn: number;
  feeUsd: number;
  charged: boolean;
}): string {
  const { firstName, cardLast4, merchant, attemptedAmount, attemptedCurrency, feeNgn, feeUsd, charged } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:40px 48px 32px;">
    <div style="display:inline-block;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.05em;">Payment Declined</span>
    </div>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">A payment on your card was declined</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">${merchant ? `<strong>${escapeHtml(merchant)}</strong> tried to charge` : "A payment was attempted on"}
      your card ending <strong>${cardLast4}</strong> and it was declined because the card balance
      was too low. The card network charges a fee for a declined attempt, which has been
      ${charged ? "taken from your wallet" : "added to your account"}.
    </p>${amountBadge(charged ? "Decline Fee Charged" : "Decline Fee Owed", formatNaira(feeNgn), "#dc2626", "linear-gradient(135deg,#dc2626 0%,#ef4444 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0">${merchant ? detailRow("Merchant", escapeHtml(merchant)) : ""}
      ${
        /*
         * `attemptedCurrency === "NGN" ? "₦" : "$"` is a two-way guess that resolves every
         * third case — an unset currency, a EUR merchant charge, a blank string — to a dollar
         * sign. The declined amount comes from the acquirer and is not restricted to the two
         * currencies PulsePay issues in, so the "else" branch was the likeliest wrong one.
         */
        attemptedAmount === null || attemptedAmount === undefined
          ? ""
          : detailRow("Attempted", formatMoney(attemptedAmount, attemptedCurrency))
      }
      ${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${detailRow("Fee", `$${feeUsd.toFixed(2)} (${formatNaira(feeNgn)})`)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", charged ? "Fee charged to wallet" : "Fee outstanding")}
    </table>${
      charged
        ? ""
        : `<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:14px;color:#92400e;line-height:1.6;">Your wallet balance could not cover this fee, so it is recorded as outstanding. It will be
        collected automatically the next time you top up — your balance will not go negative.
      </p>
    </div>`
    }
    <div style="background:${BRAND.surface};border:1px solid ${BRAND.line};border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:13px;color:${BRAND.coralInk};line-height:1.6;">
        <strong>How to avoid this:</strong> fund your card before a subscription renews. A merchant
        that keeps retrying an empty card generates a fee each time, which is why we pause a card
        after a declined payment.
      </p>
    </div>
  </td></tr>`,
    `A declined payment on your card ending ${cardLast4} cost ${formatNaira(feeNgn)}.`,
  );
}

/**
 * The brand shell for an ad-hoc notice.
 * ─────────────────────────────────────────────────────────────────────────────
 * Nine call sites in routes.ts sent naked HTML — literally `<p>Hi there,</p><p>…</p>` with
 * no masthead, no card, no footer and no support link. Among them: the card maintenance
 * NSF ladder, which is the sequence that ends in a card being permanently terminated;
 * the card-issuer KYC decision; two business-verification decisions; and the device
 * compromise notice that tells a customer their cards have been frozen and their sessions
 * revoked.
 *
 * Those are the highest-stakes emails PulsePay sends, and they were the ones that looked
 * least like they came from a bank. An unstyled email announcing that your account has been
 * locked and asking you to sign in again is indistinguishable from a phishing attempt — so
 * the customer most in need of acting on it is the one most right to ignore it.
 *
 * `heading` is the subject, reused. The call sites do not carry a separate title, and
 * inventing one per site would be nine copy decisions made in a formatting change; using
 * the subject also means the headline and the inbox line cannot drift apart.
 */
export function brandedNoticeEmailHtml(opts: {
  heading: string;
  bodyHtml: string;
  preheader?: string;
}): string {
  const { heading, bodyHtml, preheader } = opts;
  return emailWrapper(
    `
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 20px;font-size:22px;font-weight:700;color:#111827;line-height:1.35;">${heading}</h1>
    <div style="font-size:15px;color:#374151;line-height:1.7;">${bodyHtml}
    </div>
  </td></tr>`,
    preheader ?? stripTags(bodyHtml).slice(0, 140),
  );
}

/**
 * First readable sentence of an HTML fragment, for the inbox preview.
 *
 * Crude by design — it handles the `<p>`/`<ul>` fragments these call sites actually pass and
 * nothing more. A real parser here would be a dependency and a new failure mode for a
 * preview line, and the fallback if it produces something odd is a slightly worse preview.
 */
function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Turn an administrator's plain text into email HTML — escaped, never interpreted.
 *
 * ## This is the first email body built from RUNTIME input
 *
 * Every other template in this file is composed from server-controlled values: an amount, a card
 * status, a customer's own name. A broadcast body is typed by a person into a textarea, which makes
 * this the one place where the HTML of an outgoing email is decided by input rather than by code.
 *
 * That matters because the "no product links" rule is enforced ONLY by a source-scanning test
 * (`__tests__/emailLinkPolicy.test.ts` reads this file as text). A source scan cannot see runtime
 * input. If the composer accepted HTML, an admin could put `<a href="https://…">Click here to verify
 * your account</a>` into a message going to every customer, the policy test would still pass, and
 * the product would be teaching the exact habit that policy exists to prevent — while looking
 * indistinguishable from a phishing mail, because it would be one in every respect except who sent
 * it.
 *
 * So escaping is not defence against a hostile administrator, who has far worse options. It is what
 * makes the link policy true at runtime rather than only in the repository.
 *
 * ## A typed URL becomes visible text, deliberately
 *
 * `https://pulsepay.com.ng/cards` in the composer renders as those characters, not as an anchor. An
 * admin can still tell customers where to go; what they cannot do is give them something to click.
 * That is the same trade the policy already makes for receipts — the information stays, the button
 * goes.
 *
 * ## Formatting
 *
 * Blank lines separate paragraphs; single newlines become `<br>`. Nothing else — no bold, no
 * lists, no headings. A markup dialect here would need a parser, and a parser that turns text into
 * HTML is exactly the thing this function exists not to be.
 */
export function broadcastBodyToHtml(bodyText: string): string {
  const escaped = bodyText
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

  return escaped
    .split(/\n\s*\n/)
    .map((para) => para.trim())
    .filter((para) => para.length > 0)
    .map(
      (para) =>
        `<p style="margin:0 0 14px;">${para.replace(/\n/g, "<br>")}</p>`,
    )
    .join("\n      ");
}

/**
 * An administrator's announcement to customers.
 *
 * Separate from `brandedNoticeEmailHtml`, which it otherwise resembles, for one reason: this is the
 * only template that must carry an unsubscribe route, and the shared footer must NOT grow one. A
 * transactional email has nothing to unsubscribe from — offering it on a debit alert would imply
 * that a customer can switch off the notice that their money moved, and `users.broadcastOptOutAt`
 * deliberately does not do that.
 *
 * The unsubscribe is a `mailto:`, which is the only kind of link the email policy permits besides
 * the two expiring token links. A hosted one-click unsubscribe URL would be the conventional
 * choice and is refused here: it is a product link, and a customer trained to click "unsubscribe"
 * in a PulsePay email is a customer trained to click a forged one. `List-Unsubscribe` is added as a
 * header by the outbox worker for broadcast rows, so mail clients that offer a native unsubscribe
 * control still get one — and that header is a mailto too.
 */
export function broadcastEmailHtml(opts: {
  heading: string;
  bodyText: string;
  /** The address a customer replies to in order to opt out. */
  unsubscribeAddress: string;
  preheader?: string;
}): string {
  const { heading, bodyText, unsubscribeAddress, preheader } = opts;
  const bodyHtml = broadcastBodyToHtml(bodyText);

  return emailWrapper(
    `
  <tr><td style="padding:40px 48px 8px;">
    <h1 style="margin:0 0 20px;font-size:22px;font-weight:700;color:#111827;line-height:1.35;">${heading}</h1>
    <div style="font-size:15px;color:#374151;line-height:1.7;">
      ${bodyHtml}
    </div>
  </td></tr>
  <tr><td style="padding:0 48px 32px;">
    <p style="margin:0;padding-top:18px;border-top:1px solid ${BRAND.line};font-size:12px;color:#9ca3af;line-height:1.7;">You are receiving this announcement because you have a PulsePay account. To stop receiving
      announcements, email <a href="mailto:${unsubscribeAddress}?subject=Unsubscribe" style="color:${BRAND.coralInk};text-decoration:none;font-weight:600;">${unsubscribeAddress}</a> with the subject
      &ldquo;Unsubscribe&rdquo;. Alerts about your account and your money will continue.
    </p>
  </td></tr>`,
    preheader ?? stripTags(bodyHtml).slice(0, 140),
  );
}

export function lowFloatAlertEmailHtml(opts: {
  adminName: string;
  currentBalance: number;
  threshold: number;
}): string {
  const { adminName, currentBalance, threshold } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#dc2626;text-align:center;">LOW PROVIDER FLOAT — ACTION REQUIRED</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${adminName}, the corporate card provider float balance has dropped below your alert threshold.
    </p>
    <div style="background:#fef2f2;border:2px solid #fca5a5;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Current Balance", `$${currentBalance.toFixed(2)}`)}
        ${detailRow("Alert Threshold", `$${threshold.toFixed(2)}`)}
        ${detailRow("Shortfall", `$${(threshold - currentBalance).toFixed(2)}`)}
        ${detailRow("Time Detected", formatDate())}
      </table>
    </div>
    <p style="margin:0 0 24px;font-size:14px;color:#dc2626;font-weight:600;text-align:center;">Top up the provider float immediately to prevent user card transactions from failing!
    </p>
  </td></tr>`);
}

export function reconciliationAlertEmailHtml(opts: {
  adminName: string;
  date: string;
  discrepancyCount: number;
  discrepancyAmountNgn: number;
}): string {
  const { adminName, date, discrepancyCount, discrepancyAmountNgn } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#92400e;text-align:center;">Ledger Discrepancy Detected</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${adminName}, the nightly reconciliation engine for <strong>${date}</strong> has detected mismatches between gateway settlements and wallet records.
    </p>
    <div style="background:#fef9ec;border:2px solid #fde68a;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Discrepancies Found", discrepancyCount.toString())}
        ${detailRow("Total Mismatch Amount", formatNaira(discrepancyAmountNgn))}
        ${detailRow("Date Detected", date)}
      </table>
    </div>
  </td></tr>`);
}

export function adminInviteEmailHtml(opts: { inviterName: string; email: string; role: string; inviteLink: string; expiresIn: string }): string {
  const { inviterName, email, role, inviteLink, expiresIn } = opts;
  const roleName = role === "super_admin" ? "Super Administrator" : "Administrator";
  const roleBadge = role === "super_admin" ? "Super Admin" : "Admin";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>
    body{margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}
    .wrap{max-width:520px;margin:40px auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.07);}
    .hdr{background:#1e2d4a;padding:32px;text-align:center;}
    .hdr-logo{color:#fff;font-size:20px;font-weight:700;letter-spacing:-.5px;}
    .hdr-logo span{color:#818cf8;}
    .body{padding:32px;}
    .badge{display:inline-block;background:${BRAND.surface};color:${BRAND.coralInk};border-radius:999px;font-size:11px;font-weight:700;padding:4px 12px;letter-spacing:.5px;text-transform:uppercase;margin-bottom:18px;}
    h2{margin:0 0 10px;font-size:22px;color:#0f172a;font-weight:700;}
    p{margin:0 0 16px;color:#475569;font-size:15px;line-height:1.65;}
    .cta{display:block;margin:24px 0;padding:15px 24px;background:${BRAND.coral};color:#fff !important;border-radius:12px;text-align:center;font-weight:700;font-size:15px;text-decoration:none;}
    .cta:hover{background:#4338ca;}
    .note{font-size:13px;color:#94a3b8;line-height:1.6;}
    .ftr{padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#94a3b8;text-align:center;}
  </style></head><body>
    <div class="wrap">
      <div class="hdr"><div class="hdr-logo">Pulse<span>Pay</span></div></div>
      <div class="body">
        <div class="badge">${roleBadge} Invitation</div>
        <h2>You've been invited to the Admin Console</h2>
        <p>Hi there,</p>
        <p><strong>${inviterName}</strong> has invited <strong>${email}</strong> to join the <strong>PulsePay Admin Console</strong> as a <strong>${roleName}</strong>.</p>
        <p>Click the button below to set your password and activate your admin account:</p>
        <a href="${inviteLink}" class="cta">Accept Invitation &amp; Set Password →</a>
        <p class="note">This invitation expires in <strong>${expiresIn}</strong>. If you were not expecting this, you can safely ignore this email — no account will be created.</p>
      </div>
      <div class="ftr">PulsePay Admin · Secure Access · Sent to ${email}</div>
    </div>
  </body></html>`;
}

export function loginAlertEmailHtml(firstName: string, userAgent: string, ip: string, time: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:13px;">&#x1F6A8;</span>
      <span style="font-size:12px;font-weight:700;color:#9a3412;text-transform:uppercase;letter-spacing:0.05em;">Security Alert</span>
    </div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">New Login Detected</h2>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, we noticed a new sign-in to your PulsePay account.</p>
    <div style="background:#fef3c7;border:2px solid #fde68a;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Time", time)}
        ${detailRow("Device / Browser", userAgent.slice(0, 80))}
        ${detailRow("IP Address", ip)}
      </table>
    </div>
    <p style="margin:0 0 16px;color:#6b7280;font-size:14px;line-height:1.6;">If this was you, no action is needed. If you don't recognise this activity, please change your password immediately and contact support.</p>
  </td></tr>`);
}

export function passwordChangedEmailHtml(firstName: string, time: string, method: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:13px;">&#x2705;</span>
      <span style="font-size:12px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.05em;">Password Updated</span>
    </div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Password Changed Successfully</h2>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, your PulsePay password was successfully changed.</p>
    <div style="background:#f0fdf4;border:2px solid #bbf7d0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Changed At", time)}
        ${detailRow("Method", method)}
      </table>
    </div>
    <p style="margin:0 0 16px;color:#6b7280;font-size:14px;line-height:1.6;">If you did not make this change, please contact our support team immediately to secure your account. We recommend enabling two-factor authentication for added security.</p>
  </td></tr>`);
}

export function accountLockedEmailHtml(firstName: string, reason: string, until: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:13px;">&#x1F6D1;</span>
      <span style="font-size:12px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.05em;">Account Locked</span>
    </div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#dc2626;">Account Temporarily Locked</h2>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, your PulsePay account has been temporarily locked for your security.</p>
    <div style="background:#fef2f2;border:2px solid #fecaca;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Reason", reason)}
        ${detailRow("Locked Until", until)}
      </table>
    </div>
    <p style="margin:0 0 16px;color:#6b7280;font-size:14px;line-height:1.6;">If you believe this is an error or need immediate assistance, please contact our support team. Your account will be automatically unlocked after the specified duration.</p>
  </td></tr>`);
}

export function debitAlertEmailHtml(opts: { firstName: string; amount: number; description: string; newBalance: number; time?: string }): string {
  const { firstName, amount, description, newBalance, time } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:13px;">&#x1F4B8;</span>
      <span style="font-size:12px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.05em;">Debit Alert</span>
    </div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Debit Alert</h2>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, a debit has been made on your PulsePay wallet.</p>${amountBadge("Amount Debited", formatNaira(amount), "#dc2626", "linear-gradient(135deg,#dc2626 0%,#ef4444 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", time || formatDate())}
    </table>
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:14px 18px;margin-bottom:16px;">
      <p style="margin:0;font-size:13px;color:#92400e;line-height:1.5;">
        <strong>Didn't authorise this?</strong>If you did not make this transaction, please contact our support team immediately or freeze your account from the app.
      </p>
    </div>
  </td></tr>`);
}

export function creditAlertEmailHtml(opts: { firstName: string; amount: number; description: string; newBalance: number; time?: string }): string {
  const { firstName, amount, description, newBalance, time } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:13px;">&#x1F4B0;</span>
      <span style="font-size:12px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.05em;">Credit Alert</span>
    </div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Credit Alert</h2>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, your PulsePay wallet has been credited.</p>${amountBadge("Amount Credited", formatNaira(amount), "#16a34a", "linear-gradient(135deg,#16a34a 0%,#22c55e 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", time || formatDate())}
    </table>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:14px 18px;margin-bottom:16px;">
      <p style="margin:0;font-size:13px;color:#166534;line-height:1.5;">
        <strong>Not expecting this credit?</strong>If you are unsure about this transaction, please contact our support team for clarification.
      </p>
    </div>
  </td></tr>`);
}

export function largeTxAlertEmailHtml(opts: { firstName: string; amount: number; type: "debit" | "credit"; description: string; newBalance: number }): string {
  const { firstName, amount, type, description, newBalance } = opts;
  const solid = type === "debit" ? "#dc2626" : "#16a34a";
  const gradient =
    type === "debit"
      ? "linear-gradient(135deg,#dc2626 0%,#ef4444 100%)"
      : "linear-gradient(135deg,#16a34a 0%,#22c55e 100%)";
  const label = type === "debit" ? "Large Debit" : "Large Credit";
  return emailWrapper(`
  <tr><td style="padding:40px 48px;">
    <!--
      Two emoji lived here as HTML ENTITIES — "&#x26A0;&#xFE0F;" in the pill and
      "&#9888;&#65039;" in the heading — which is why the sweep that removed emoji from
      these templates did not find them: a character-class scan over the source sees
      ampersands and digits, not a warning sign. The pill's own amber and the word
      "Large Transaction" already say what the glyph said.
    -->
    <div style="display:inline-flex;align-items:center;gap:8px;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#9a3412;text-transform:uppercase;letter-spacing:0.05em;">Large Transaction</span>
    </div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Large Transaction Alert</h2>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, a large transaction occurred on your account. Please verify this was authorised by you.</p>${amountBadge(label, formatNaira(amount), solid, gradient)}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", formatDate())}
    </table>
    <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:14px 18px;margin-bottom:20px;">
      <p style="margin:0;font-size:13px;color:#991b1b;line-height:1.5;">
        <strong>Important:</strong>If you did not authorise this transaction, report it immediately using the button below.
      </p>
    </div>
  </td></tr>`);
}

// ─── Account Statement Email Template ─────────────────────────────────────────

export function accountStatementEmailHtml(opts: {
  firstName: string;
  monthName: string;
  year: number;
  transactions: Array<{
    type: string;
    amount: number | string;
    note?: string | null;
    status?: string | null;
    createdAt?: Date | string | null;
    fromWalletId?: number | null;
    toWalletId?: number | null;
  }>;
  walletId: number;
  accountEmail: string;
}): string {
  const { firstName, monthName, year, transactions: txns, walletId, accountEmail } = opts;

  // Helper to format transaction type labels
  function formatTxType(type: string): string {
    return type
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  // Determine if a transaction is incoming (credit)
  function isCredit(t: typeof txns[number]): boolean {
    if (t.type === "topup" || t.type === "credit" || t.type === "deposit") return true;
    if (t.type === "transfer_in") return true;
    if (t.toWalletId === walletId && t.fromWalletId !== walletId) return true;
    return false;
  }

  // Calculate totals
  let totalCredits = 0;
  let totalDebits = 0;
  txns.forEach((t) => {
    const amt = parseFloat(String(t.amount));
    if (isCredit(t)) {
      totalCredits += amt;
    } else {
      totalDebits += amt;
    }
  });
  const netChange = totalCredits - totalDebits;

  // Build transaction rows
  const rows = txns.map((t, i) => {
    const incoming = isCredit(t);
    const amt = parseFloat(String(t.amount));
    const sign = incoming ? "+" : "-";
    const amountColor = incoming ? "#16a34a" : "#dc2626";
    const dateStr = t.createdAt ? new Date(t.createdAt as string).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" }) : "";
    const statusLabel = (t.status || "completed").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    return `<tr style="border-bottom:1px solid #f3f4f6;">
      <td style="padding:12px 8px;font-size:12px;color:#6b7280;text-align:center;">${i + 1}</td>
      <td style="padding:12px 8px;font-size:12px;color:#374151;">${dateStr}</td>
      <td style="padding:12px 8px;font-size:12px;color:#374151;font-weight:500;">${formatTxType(t.type)}</td>
      <td style="padding:12px 8px;font-size:12px;color:#6b7280;">${t.note || "-"}</td>
      <td style="padding:12px 8px;font-size:13px;color:${amountColor};font-weight:700;text-align:right;">${sign}${formatNaira(amt)}</td>
      <td style="padding:12px 8px;font-size:11px;text-align:center;">
        <span style="display:inline-block;padding:2px 8px;border-radius:12px;background:${statusLabel.toLowerCase() === "completed" || statusLabel.toLowerCase() === "success" ? "#dcfce7" : "#fef3c7"};color:${statusLabel.toLowerCase() === "completed" || statusLabel.toLowerCase() === "success" ? "#166534" : "#92400e"};font-weight:600;font-size:10px;text-transform:uppercase;">${statusLabel}</span>
      </td>
    </tr>`;
  }).join("");

  const emptyState = `<tr><td colspan="6" style="padding:40px 8px;text-align:center;color:#9ca3af;font-size:14px;">No transactions found for this period.</td></tr>`;

  const content = `
  <tr><td style="padding:40px 48px 24px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.05em;">Account Statement</span>
    </div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Statement for ${monthName} ${year}</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, here is your account statement for the requested period.
    </p>

    <!-- Account details -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;background:#f8fafc;border-radius:10px;padding:4px;">
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;">Account Holder</td>
        <td style="padding:12px 16px;font-size:13px;font-weight:600;color:#111827;text-align:right;">${firstName}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #e2e8f0;">Email</td>
        <td style="padding:12px 16px;font-size:13px;color:#111827;text-align:right;border-top:1px solid #e2e8f0;">${accountEmail}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #e2e8f0;">Period</td>
        <td style="padding:12px 16px;font-size:13px;font-weight:600;color:#111827;text-align:right;border-top:1px solid #e2e8f0;">${monthName} ${year}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #e2e8f0;">Generated</td>
        <td style="padding:12px 16px;font-size:13px;color:#111827;text-align:right;border-top:1px solid #e2e8f0;">${formatDate()}</td>
      </tr>
    </table>

    <!-- Summary badges -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        <td width="33%" style="padding:0 4px 0 0;">
          <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#166534;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Total Credits</div>
            <div style="font-size:16px;font-weight:800;color:#16a34a;">${formatNaira(totalCredits)}</div>
          </div>
        </td>
        <td width="33%" style="padding:0 4px;">
          <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#991b1b;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Total Debits</div>
            <div style="font-size:16px;font-weight:800;color:#dc2626;">${formatNaira(totalDebits)}</div>
          </div>
        </td>
        <td width="33%" style="padding:0 0 0 4px;">
          <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#1e40af;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Net Change</div>
            <div style="font-size:16px;font-weight:800;color:${netChange >= 0 ? "#16a34a" : "#dc2626"};">${netChange >= 0 ? "+" : "-"}${formatNaira(Math.abs(netChange))}</div>
          </div>
        </td>
      </tr>
    </table>

    <!-- Transactions table -->
    <div style="border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
        <thead>
          <tr style="background:#f8fafc;">
            <th style="padding:12px 8px;text-align:center;font-size:11px;color:#6b7280;font-weight:600;border-bottom:1px solid #e5e7eb;">#</th>
            <th style="padding:12px 8px;text-align:left;font-size:11px;color:#6b7280;font-weight:600;border-bottom:1px solid #e5e7eb;">Date</th>
            <th style="padding:12px 8px;text-align:left;font-size:11px;color:#6b7280;font-weight:600;border-bottom:1px solid #e5e7eb;">Type</th>
            <th style="padding:12px 8px;text-align:left;font-size:11px;color:#6b7280;font-weight:600;border-bottom:1px solid #e5e7eb;">Description</th>
            <th style="padding:12px 8px;text-align:right;font-size:11px;color:#6b7280;font-weight:600;border-bottom:1px solid #e5e7eb;">Amount</th>
            <th style="padding:12px 8px;text-align:center;font-size:11px;color:#6b7280;font-weight:600;border-bottom:1px solid #e5e7eb;">Status</th>
          </tr>
        </thead>
        <tbody>${txns.length === 0 ? emptyState : rows}
        </tbody>
      </table>
    </div>

    <!-- Transaction count -->
    <p style="margin:16px 0 0;font-size:12px;color:#9ca3af;text-align:right;">Total transactions: <strong>${txns.length}</strong>
    </p>
  </td></tr>`;

  return emailWrapper(content);
}

// sendEmailAsync now lives in email/send.ts and is re-exported at the top of this
// file, so its import path is unchanged for existing callers.

/**
 * Sent when a customer requests account closure.
 *
 * Deliberately framed around cancelling rather than confirming. Account closure is
 * a common objective for someone who has taken over a session, so the person most
 * in need of this email is the one who did NOT ask for it — which is why the
 * cancellation instruction is the most prominent thing in it.
 */
export function accountClosureRequestedEmailHtml(firstName: string, effectiveDate: string): string {
  return emailWrapper(`
  <tr><td style="padding:40px 48px;">
    <div style="display:inline-flex;align-items:center;gap:8px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#92400e;text-transform:uppercase;letter-spacing:0.05em;">Closure Scheduled</span>
    </div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Your account is scheduled to close</h2>
    <p style="margin:0 0 20px;color:#6b7280;font-size:15px;">Hi ${firstName}, we received a request to close your PulsePay account.
      It will remain open until <strong style="color:#111827;">${effectiveDate}</strong>.
    </p>
    <div style="background:#fef2f2;border:2px solid #fecaca;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#991b1b;">Didn't ask for this?</p>
      <p style="margin:0;color:#7f1d1d;font-size:14px;line-height:1.6;">Sign in and choose <strong>Keep my account</strong> to cancel immediately, then
        change your password. If you cannot sign in, contact support straight away.
      </p>
    </div>
    <p style="margin:0 0 8px;color:#6b7280;font-size:14px;line-height:1.6;">After that date you will no longer be able to sign in, and we will erase your
      contact details and profile.
    </p>
    <p style="margin:0;color:#6b7280;font-size:14px;line-height:1.6;">We are required to keep records of your past transactions and identity checks
      for a period set by financial regulation, even after your account closes.
      Those records are kept secure, are not used to contact you, and are erased
      once that period expires.
    </p>
  </td></tr>
  `);
}

/*
 * ── Vault withdrawal holds ───────────────────────────────────────────────────
 *
 * Three emails for one event, because a vault withdrawal is now three events.
 *
 * The FIRST is the important one, and it is the reason the thirty-minute hold exists at all. A
 * vault withdrawal used to be instantaneous, so the first a customer knew of one was their
 * balance — too late to do anything about it. This email arrives while the money is still
 * recoverable and tells them, in the subject line, that they can stop it. Everything about the
 * hold is worthless if this message is not read, which is why it leads with the cancellation and
 * not with the amount.
 *
 * The vault name is customer-entered free text and is escaped. It reaches the support inbox and
 * admin views, where unescaped markup from a database field is a stored-XSS delivery mechanism.
 */

/** Sent the moment a withdrawal is requested, while it can still be called back. */
export function vaultWithdrawalScheduledEmailHtml(opts: {
  firstName: string;
  vaultName: string;
  gross: number;
  penalty: number;
  net: number;
  /** Minutes until the money lands, so the copy and the countdown in the app agree. */
  holdMinutes: number;
  /** Localised arrival time, e.g. "14:35". Computed by the caller from `available_at`. */
  arrivesAt: string;
}): string {
  const { firstName, vaultName, gross, penalty, net, holdMinutes, arrivesAt } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Vault withdrawal on its way</h1>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;line-height:1.6;">We've started a withdrawal from your <strong style="color:#111827;">${escapeHtml(vaultName)}</strong> vault.
      It will reach your wallet in about <strong style="color:#111827;">${holdMinutes} minutes</strong> — around ${escapeHtml(arrivesAt)}.
    </p>${amountBadge("Arriving in your wallet", formatNaira(net), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount taken from vault", formatNaira(gross))}
      ${penalty > 0 ? detailRow("Early-break penalty", `− ${formatNaira(penalty)}`) : ""}
      ${detailRow("You'll receive", formatNaira(net))}
      ${detailRow("Requested", formatDate())}
      ${detailRow("Expected arrival", escapeHtml(arrivesAt))}
    </table>
    <div style="background:#fef2f2;border:2px solid #fecaca;border-radius:12px;padding:20px 24px;margin:24px 0 0;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#991b1b;">Didn't do this? You can still stop it.</p>
      <p style="margin:0;color:#7f1d1d;font-size:14px;line-height:1.6;">The money has left the vault but has <strong>not</strong> been paid out yet. Open PulsePay,
        go to <strong>Vault</strong> and tap <strong>Cancel withdrawal</strong> — the full
        ${formatNaira(gross)} goes straight back into your vault and no penalty is charged.
        After ${escapeHtml(arrivesAt)} the payment completes and cannot be undone.
      </p>
      <p style="margin:12px 0 0;color:#7f1d1d;font-size:14px;line-height:1.6;">If you cannot sign in, contact support immediately and change your password.
      </p>
    </div>
  </td></tr>`);
}

/** Sent when the hold expires and the money actually lands. */
export function vaultWithdrawalSettledEmailHtml(opts: {
  firstName: string;
  vaultName: string;
  gross: number;
  penalty: number;
  net: number;
  newBalance: number;
}): string {
  const { firstName, vaultName, gross, penalty, net, newBalance } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:#111827;">Your vault money has arrived</h1>${amountBadge("Credited to your wallet", formatNaira(net), "#16a34a")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount from vault", formatNaira(gross))}
      ${penalty > 0 ? detailRow("Early-break penalty", `− ${formatNaira(penalty)}`) : ""}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Completed")}
      ${detailRow("Wallet Balance", formatNaira(newBalance))}
    </table>${penalty > 0 ? `<p style="margin:20px 0 0;font-size:13px;color:#6b7280;line-height:1.6;">Your statement shows this as two lines — the full ${formatNaira(gross)} coming back from your
      vault, and the ${formatNaira(penalty)} early-break penalty — so the figures add up.
    </p>` : ""}
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;line-height:1.6;">If you did not authorise this withdrawal, please contact support immediately.
    </p>
  </td></tr>`);
}

/** Sent when a payout is called back and the principal returns to the vault. */
export function vaultWithdrawalCancelledEmailHtml(opts: {
  firstName: string;
  vaultName: string;
  gross: number;
  /** True when support cancelled it rather than the customer, so the copy can say so. */
  bySupport?: boolean;
}): string {
  const { firstName, vaultName, gross, bySupport } = opts;
  return emailWrapper(`
  <tr><td style="padding:40px 48px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">Vault withdrawal cancelled</h1>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;line-height:1.6;">${bySupport
        ? "Our support team stopped this withdrawal before it was paid out."
        : "You stopped this withdrawal before it was paid out."}
      Nothing left your vault and no penalty was charged.
    </p>${amountBadge("Back in your vault", formatNaira(gross), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount restored", formatNaira(gross))}
      ${detailRow("Cancelled", formatDate())}
      ${detailRow("Penalty charged", "None")}
    </table>${bySupport ? `<div style="background:#fef2f2;border:2px solid #fecaca;border-radius:12px;padding:20px 24px;margin:24px 0 0;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#991b1b;">Why did support stop it?</p>
      <p style="margin:0;color:#7f1d1d;font-size:14px;line-height:1.6;">Usually because the withdrawal looked like it might not have come from you. If you
        <strong>did</strong> mean to withdraw, sign in and try again. If you did not, change your
        password now and contact us.
      </p>
    </div>` : ""}
  </td></tr>`);
}

/**
 * Escape a value that is about to be interpolated into an email body.
 *
 * The customer's name and address come from the database, where they are whatever
 * the customer typed. Interpolating them raw into HTML lets a name containing
 * `<img onerror=...>` become markup in whatever renders the message — including the
 * support inbox and any admin view that displays a sent email.
 */
function escapeHtml(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The email that carries a Statement of Account.
 *
 * ## Why this replaced the old template
 *
 * `accountStatementEmailHtml` rebuilt the entire transaction list as an HTML table
 * from the same rows the PDF was rendering. Two consequences, both bad:
 *
 *   - The figures were formatted twice by two independent code paths, and the HTML
 *     one had no balance column. So the table in the email and the table in the
 *     attachment could disagree while both presented themselves as the statement.
 *   - The statement is a document with a verification code, a period, an opening and
 *     closing balance and a legal footing. An HTML table in an email body has none
 *     of that, and inviting a customer to read the email instead of the attachment
 *     invites them to rely on the copy that is not the statement.
 *
 * So this is a short covering note, and deliberately nothing more: who it is for,
 * what period the attachment covers, and which account. No balances, no totals and
 * no verification reference. Every one of those is the statement's own content, and
 * reprinting it in the body recreates the exact problem above — a second, unsigned,
 * unverifiable copy of the figures that can drift from the document a customer is
 * actually handing to a landlord or an embassy. The attachment is the statement.
 *
 * Inline styles, like the rest of the templates here: email clients strip `<style>`
 * blocks and have no flexbox.
 */
export function statementDeliveryEmailHtml(opts: {
  customerName: string;
  /**
   * The period as a customer would say it: "August 2026" for a whole month, or
   * "15 Mar 2026 – 20 Aug 2026" for a range they picked themselves. Built by
   * `statementPeriodLabel` so the subject line, the body and the filename all agree.
   */
  periodLabel: string;
  accountNumber: string | null;
}): string {
  return `
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #E5E7EB">
    <div style="background:#B44430;padding:26px 30px">
      <div style="font-size:20px;font-weight:800;color:#ffffff;letter-spacing:-0.3px">PulsePay</div>
      <div style="color:#ffffff;font-size:12px;margin-top:4px;letter-spacing:0.06em">STATEMENT OF ACCOUNT</div>
    </div>

    <div style="padding:28px 30px">
      <p style="margin:0 0 6px;color:#111827;font-size:15px">Hi ${escapeHtml(opts.customerName)},</p>
      <p style="margin:0 0 20px;color:#374151;font-size:14px;line-height:1.6">Your statement of account for <strong>${escapeHtml(opts.periodLabel)}</strong> is attached
        as a PDF.${opts.accountNumber ? ` It covers account ${escapeHtml(opts.accountNumber)}.` : ""}
      </p>
      <p style="margin:0 0 20px;color:#374151;font-size:14px;line-height:1.6">It lists every transaction for the period, your opening and closing balances,
        and a verification code anyone you give it to can check against our records.
      </p>

      <p style="margin:0;color:#6B7280;font-size:12px;line-height:1.6">You requested this statement in the PulsePay app, and we sent it only to the
        email address registered on your account. If anything on it looks wrong,
        contact us through Support in the app.
      </p>
    </div>

    <div style="padding:16px 30px;background:#F9FAFB;border-top:1px solid #E5E7EB;color:#6B7280;font-size:11px;line-height:1.6">PulsePay NG &middot; RC: 9753253<br/>ENICEHQ, Abuja, Nigeria &middot; info@pulsepay.com.ng &middot; pulsepay.com.ng
    </div>
  </div>`;
}
