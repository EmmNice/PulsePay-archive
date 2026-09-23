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
/*
 * The design system. Templates in this file compose these rather than opening tables and choosing
 * paddings — see the docblock at the top of `email/components.ts` for the four defects that motivated
 * it (nothing responsive, `inline-flex` in nine templates, no button primitive, eleven ad-hoc panel
 * palettes for four semantic states).
 */
import { EMAIL_BRAND as EMAIL_BRAND_TOKENS, type ToneName } from "./email/theme.js";
import {
  amountPanel,
  button as ctaButton,
  closingNote,
  codePanel,
  escapeHtml as escapeHtmlShared,
  headline,
  infoRow,
  lede,
  notice,
  OPERATING_COMPANY,
  paragraph,
  pill,
  pillRow,
  section,
  securityNotice,
  shell,
} from "./email/components.js";
import { formatMoney } from "./moneyFormat.js";
import { parseMeterToken } from "./electricityToken.js";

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
/*
 * ── THE PALETTE NOW LIVES IN `email/theme.ts`, AND IS RE-EXPORTED HERE ─────────
 *
 * Re-exported rather than moved outright, because `EMAIL_BRAND` is imported from `./email` by
 * `device-auth.ts`, `support/notify.ts`, `routes.ts` and `brand-consistency.test.ts` — and that test
 * exists precisely because a module which cannot import the palette writes its own hexes instead.
 * Breaking those four imports to tidy a file would recreate the drift the palette was centralised
 * to stop.
 *
 * `theme.ts` now also holds the type scale, the spacing steps, the four semantic tones and the
 * layout widths — the values that were literals repeated across 46 templates, and the actual reason
 * eleven emails looked like eleven products. A colour is easy to centralise because it has an
 * obvious name; a padding is not, so nobody did.
 */
export { EMAIL_BRAND } from "./email/theme.js";

/** Local alias, so the ~80 existing `BRAND.x` references are untouched. */
const BRAND = EMAIL_BRAND_TOKENS;

/*
 * `BRAND_MARK_URL` IS GONE.
 *
 * It pointed at a hosted PNG for a masthead that was reverted to live type two changes ago — see
 * the note on the lock-up in `components.ts` for why an `<img>` was the wrong trade for
 * transactional mail. Nothing has referenced it since; the only mention left in the repository was a
 * test asserting a body does NOT contain it. A dead constant naming a remote image asset, sitting in
 * the template layer, is an invitation to reintroduce exactly the dependency that was removed.
 */

/*
 * ── `emailLockup` AND `preheaderBlock` MOVED TO `email/components.ts` ──────────
 *
 * Both were only ever called by the shell, and the shell is now `components.shell`. Left here they
 * would be two dead private functions emitting a masthead and a preheader that nothing renders —
 * which is exactly how a second, divergent masthead gets introduced by someone who finds the local
 * one first.
 *
 * The reasoning they carried is preserved at the new definitions, because it is the kind that gets
 * re-litigated: the wordmark is set in TYPE rather than shipped as an `<img>` (Gmail and Outlook
 * block remote images for a first-time sender, so a logo image is precisely what a new customer does
 * NOT see, and a security email must survive images-off), and `bgcolor` is duplicated as an
 * attribute because Outlook renders through Word and drops `background` from a cell's style.
 */

/**
 * The message shell — now `components.shell`, which is RESPONSIVE.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this replaced, and why it was the biggest defect in the layer
 *
 * The body of this function used to be the whole shell, and it opened with
 * `<table width="540">`. There were no media queries anywhere in the email layer — `grep "@media"`
 * over this file returned nothing — while a `viewport` meta tag sat in the head with nothing
 * responsive to act on.
 *
 * A fixed 540px table in a 360px viewport does not reflow. The client either scales the entire
 * message down, which renders 14px body copy at around 9px, or lets it scroll sideways. That was
 * every PulsePay email, on every phone, and phones are where most of them are read.
 *
 * `shell()` is fluid — `width="100%"` with `max-width:600px` — with an Outlook conditional supplying
 * the fixed table that Outlook needs because it does not support `max-width`, and a media query that
 * narrows the gutters and steps the type down below 620px.
 *
 * ## Kept as a wrapper rather than replaced at 44 call sites
 *
 * Deliberate. Every template already calls `emailWrapper(content, preheader)` and passes `<tr>` rows,
 * which is exactly `shell()`'s contract — so one edit here makes all 44 of them responsive at once,
 * with no change to any template and nothing for a reviewer to check per template. Rewriting 44 call
 * sites to say `shell` instead would be a large diff that changes no behaviour.
 *
 * `unsubscribeMailto` is threaded through for the broadcast templates, which are the only mail
 * allowed to carry an unsubscribe control.
 */
function emailWrapper(content: string, preheader?: string, unsubscribeMailto?: string): string {
  return shell(content, { preheader, unsubscribeMailto });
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
  return amountPanel(label, amount);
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
  /*
   * `html: true` because ~30 existing call sites pass MARKUP as the value — a `statusPill(...)`, a
   * `mailto:` anchor, a `<strong>`. Escaping it here would print the tags. The component escapes by
   * default and this delegate opts out explicitly, which is the right way round: a new caller of
   * `infoRow` is safe unless it says otherwise.
   *
   * ## `rawLabel`, and the bug that made it necessary
   *
   * The first version of this delegate let the component escape the LABEL while opting the value out.
   * That double-escaped the labels that are already HTML: `detailRow("Date &amp; time", …)` became
   * `Date &amp;amp; time`, so every receipt in production would have shown the customer the literal
   * text "Date &amp; time". Caught by reading the rendered plain-text output, not by any assertion —
   * which is the argument for rendering and looking.
   *
   * On a phone the two cells now stack into two lines (`.pp-rowlabel` / `.pp-rowvalue` in the media
   * query) instead of squeezing a label and a right-aligned value into 360px, which is what made
   * long references and bank names wrap mid-string.
   */
  return infoRow(label, value, { mono, html: true, rawLabel: true });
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
/**
 * The receipt vocabulary mapped onto the shared tones.
 *
 * The four tone triples used to live in a private map inside this function, which is why a "failed"
 * PILL and a "failed" PANEL were different reds — the panels were hand-written per template. The
 * colours now come from `TONE` in `theme.ts` and are shared with `notice()`, so the two agree by
 * construction.
 *
 * The receipt-facing names are kept because they describe the LEDGER (money in, money out) rather
 * than a sentiment, and that distinction is the reason a successful debit is deliberately not red.
 */
const PILL_TONES: Record<PillTone, ToneName> = {
  credit: "positive",
  debit: "neutral",
  pending: "caution",
  failed: "critical",
};
function statusPill(label: string, tone: PillTone): string {
  return pill(label, PILL_TONES[tone]);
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
/*
 * Moved to `transactions/customerReference.ts` and re-exported here.
 *
 * The docblock above claims this reference is the same "on the email, in the app and on the
 * receipt". The app could not produce it while it lived in this module: `email.ts` reaches the
 * database layer, so nothing in the API layer could import it and no unit test could either —
 * the same reason `cards/issuerLedgerMatch.ts` and `inbound/psbLedgerEntry.ts` were extracted.
 * It is now shared with the transaction API, which is what makes the claim true.
 */
export { customerReference } from "./transactions/customerReference.js";
// Imported as well as re-exported: the three receipt builders below call it, and a bare
// `export ... from` creates no local binding.
import { customerReference } from "./transactions/customerReference.js";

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
    info: BRAND.coral, success: "#16a34a", warning: "#d97706", alert: "#B91C1C",
  };
  const badgeColor = badgeColors[type] ?? BRAND.coral;
  const typeLabel = type.charAt(0).toUpperCase() + type.slice(1);
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    ${pillRow("New external support ticket", "caution")}
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Landing Page Contact Received</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">A visitor submitted a message from the PulsePay landing page. This user may not have a registered account.
      Just hit <strong>Reply</strong> to respond to them directly.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;color:#6b7280;">From</td>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;">
          <a href="mailto:${fromEmail}" style="color:${BRAND.coralInk};text-decoration:none;">${fromEmail}</a>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;color:#6b7280;">Priority</td>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};text-align:right;">
          <span style="display:inline-block;padding:3px 10px;background:${badgeColor};color:#ffffff;border-radius:20px;font-size:11px;font-weight:700;text-transform:uppercase;">${typeLabel}</span>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;color:#6b7280;">Subject</td>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;">${subject}</td>
      </tr>
    </table>
    <div style="background:#F3F4F6;border:1px solid #E5E7EB;border-radius:12px;padding:20px 24px;margin-bottom:28px;">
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
  /*
   * The code panel is now the shared `codePanel`, and the change is not cosmetic.
   *
   * This template set the digits in `font-family:monospace` — a bare keyword, which resolves to
   * Courier and looked unrelated to every other PulsePay message — inside a `2px dashed` border that
   * appeared nowhere else in the system. It is the one email whose entire job is to be read off one
   * screen and typed into another, so legibility of the digits is the whole design.
   */
  return emailWrapper(
    section(
      headline("Verify your email address") +
        lede(`Hi ${escapeHtml(firstName)}, enter this code to confirm your PulsePay account.`) +
        codePanel("Expires in 5 minutes", code) +
        securityNotice(
          "Do not share this code with anyone. PulsePay will never ask you for it — not by email, " +
            "not by phone, and not in the app.",
        ) +
        closingNote("If you did not create a PulsePay account, you can ignore this email."),
    ),
    "Your PulsePay verification code expires in 5 minutes",
  );
}

/**
 * The code that lets a customer add their card to Apple Pay or Google Pay.
 *
 * Same code panel as the sign-in OTP, because the job is identical — read off one screen, typed
 * into another. Names Apple Pay / Google Pay (the customer's destination wallet) and nothing about
 * how the code reached us: this is a white-label product and the issuer is never named to a
 * customer. The code is delivered here and by SMS and is never stored on our side.
 */
export function cardWalletActivationEmailHtml(firstName: string, code: string): string {
  return emailWrapper(
    section(
      headline("Your card verification code") +
        lede(
          `Hi ${escapeHtml(firstName)}, enter this code to finish adding your card to Apple Pay or Google Pay.`,
        ) +
        codePanel("Enter this in your wallet app", code) +
        securityNotice(
          "Do not share this code with anyone. PulsePay will never ask you for it — not by email, " +
            "not by phone, and not in the app.",
        ) +
        closingNote(
          "If you did not try to add your card to a phone wallet, you can ignore this email.",
        ),
    ),
    "Your card verification code",
  );
}

/**
 * Subject for the welcome email, exported so the sender does not carry its own copy.
 *
 * The body and the subject describe the same event and are changed together; keeping
 * the string here means a reworded welcome cannot end up under a stale subject line.
 */
export const WELCOME_EMAIL_SUBJECT = "Welcome to PulsePay";

export function welcomeEmailHtml(firstName: string): string {
  /*
   * ── THE FIRST MESSAGE A CUSTOMER EVER GETS FROM PULSEPAY ────────────────────
   *
   * Given its own attention because it sets the expectation every later email is read against, and
   * because the previous version read like a product tour: four features in a bordered list, each
   * with a benefit strapline, and an amber panel at the bottom. That is a SaaS onboarding email. A
   * bank's first message says who it is, what has happened, and what the customer should do next —
   * once.
   *
   * ## What changed, and why
   *
   *   • ONE next step, not four. The account exists; the thing standing between the customer and
   *     using it is BVN verification, and everything else waits on that. Listing airtime discounts
   *     beside it competes with the only instruction that matters.
   *   • The feature list is gone. It was already carrying a scar — a comment records that its emoji
   *     were blanked to `""` but the 40px icon column stayed, so every row sat indented past an
   *     empty cell. Removed rather than realigned.
   *   • `#f3f4f6` hairlines and `#FFFBEB` amber replaced by the shared tokens, so this email is the
   *     same warm grey and the same single amber as every other.
   *   • The name is ESCAPED. It was interpolated raw — the very first email PulsePay sends was the
   *     one that would render a name containing `<` as markup.
   *
   * ## There is deliberately NO button
   *
   * The design brief asks for a prominent CTA "where required", and this is a case where the honest
   * answer is that none is possible: `emailLinkPolicy` permits no link into the product, for the
   * anti-phishing reason recorded there, and a welcome email is exactly the message a phishing kit
   * imitates. So the next step is STATED rather than linked. That is a real constraint, not an
   * omission, and it is the right trade for a first message from a financial institution.
   */
  return emailWrapper(
    section(
      headline(`Welcome to PulsePay, ${firstName}`) +
        lede(
          `Your account is open. PulsePay is operated by ${OPERATING_COMPANY} and powered by a licensed ` +
            "financial institution, so your money is held under the same protections as a bank account.",
        ) +
        notice(
          "caution",
          "Open the PulsePay app and verify your BVN. Until you do, you can receive money but not " +
            "send transfers, withdraw to a bank, or create a USD card. It takes about two minutes.",
          { title: "Your next step" },
        ) +
        securityNotice(
          "PulsePay will never ask you for your PIN, your password or a one-time code — by email, " +
            "by phone, or in a message. Nobody at PulsePay needs them.",
        ) +
        closingNote("We are glad you are here."),
    ),
    "Your PulsePay account is open — verify your BVN to start sending money",
  );
}

export function passwordResetEmailHtml(firstName: string, resetLink: string): string {
  /*
   * The one button in the transactional set, and it now carries `bgcolor`.
   *
   * The hand-written anchor this replaces set `background:` in a style attribute only. Outlook renders
   * through Word, which drops `background` from a table cell — so in Outlook this was white text on
   * white, i.e. an invisible button, on the single email that exists to have its button pressed. The
   * masthead had always duplicated the colour as a `bgcolor` ATTRIBUTE for exactly this reason; the
   * buttons never did.
   *
   * The `→` glyph is gone with it. It was one of three different button treatments and the only one
   * with a trailing arrow — and an arrow inside a label is a decoration a screen reader reads aloud.
   */
  return emailWrapper(
    section(
      headline("Reset your password") +
        lede(
          `Hi ${escapeHtml(firstName || "there")}, we received a request to reset your PulsePay ` +
            `password. Use the button below — the link expires in one hour.`,
        ) +
        ctaButton(resetLink, "Reset password") +
        securityNotice(
          "If you did not ask for this, ignore this email and your password will not change. " +
            "PulsePay will never ask you for your password or a one-time code.",
        ),
    ),
    "Reset your PulsePay password — this link expires in one hour",
  );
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
  /**
   * The prepaid electricity token, when the provider returned one.
   *
   * Its own parameter, and rendered as its own block, because it used to be concatenated onto the
   * end of the description: "Electricity Bill (IKEJA) for Meter: 1111111111111. Token:
   * 26362054405982757802". That is the one string on the receipt the customer has to read digit by
   * digit and type into a meter, and it was buried at the end of a sentence, in the same weight as
   * the prose, wrapped across lines. The meter number and the token also ran together, so it was
   * not obvious where one ended and the other began.
   */
  token?: string | null;
}): string {
  const { firstName, type, amount, description, newBalance } = opts;
  /*
   * Parsed rather than printed. The provider sends a labelled, pipe-joined string carrying a token
   * and sometimes a bonus token — and sometimes a placeholder of all zeros. See electricityToken.ts.
   */
  const tokenParts = parseMeterToken(opts.token);
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">${type} Payment Successful</h1>${/* Brand-coloured, unlike its neighbours: a successful bill payment has no
          money-in/money-out polarity to signal, so this badge is PulsePay's own
          accent rather than a semantic red or green. The red/green/purple badges
          on the surrounding templates ARE semantic and are deliberately left. */
      amountBadge("Amount Paid", formatNaira(amount), BRAND.coral)}${
      /*
       * The token, before the detail table rather than inside it.
       *
       * It is not a detail — it is the thing the customer opened this email to get, and the only
       * part of it they have to transcribe by hand. Monospace so 0 and O, 1 and l are separable,
       * and `word-break` so a twenty-digit token wraps predictably instead of overflowing a phone
       * screen. Left exactly as the provider issued it: not grouped, not spaced, not truncated,
       * because a meter keypad takes the digits and nothing else, and the app shows the same
       * unbroken string.
       */
      tokenParts.token
        ? `
    <div style="background:#FFF7ED;border:1px solid #FED7AA;border-radius:12px;padding:16px 20px;margin:0 0 20px;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#9A3412;">Your meter token</p>
      <p style="margin:0;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:20px;font-weight:700;color:${BRAND.ink};word-break:break-all;line-height:1.4;">${tokenParts.token}</p>${
            /*
             * A bonus token gets its own labelled line rather than riding on the end of the first
             * behind a pipe. It used to read "Token : … | BONUS : …" INSIDE a block already headed
             * "Your meter token", so the label was duplicated, the pipe looked like noise, and a
             * second number appeared that nothing explained.
             */
            tokenParts.bonus
              ? `
      <p style="margin:12px 0 0;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#9A3412;">Bonus token</p>
      <p style="margin:0;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:20px;font-weight:700;color:${BRAND.ink};word-break:break-all;line-height:1.4;">${tokenParts.bonus}</p>`
              : ""
          }
      <p style="margin:8px 0 0;font-size:12px;color:#9A3412;">Type ${tokenParts.bonus ? "these into your meter" : "this into your meter"} to load the units.</p>
    </div>`
        : tokenParts.placeholder
          ? /*
             * The provider answered with a placeholder — all zeros. Saying so is the only honest
             * option: printing it would give the customer a number that fails at the meter with no
             * explanation, and printing nothing at all would leave them wondering whether a token
             * was ever coming.
             */
            `
    <div style="background:#FFF7ED;border:1px solid #FED7AA;border-radius:12px;padding:16px 20px;margin:0 0 20px;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#9A3412;">Your meter token</p>
      <p style="margin:0;font-size:14px;color:${BRAND.ink};line-height:1.5;">Your payment went through, but the disco has not issued your token yet. It usually follows within a few minutes — we will send it as soon as it arrives. If it does not, contact support and quote this payment.</p>
    </div>`
          : ""
    }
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">Top up for ${name}</h1>${/* Amber, not red: nothing has failed yet, and this is entirely avoidable. A red badge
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">${name} is paused</h1>${/* Muted grey, not red. Nothing has gone wrong with the account — a scheduled payment simply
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">You are now Ultimate</h1>${amountBadge("New daily limit", formatNaira(dailyNgn), BRAND.coral)}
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">About your limit upgrade request</h1>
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
  <tr><td class="pp-gutter" style="padding:36px 40px 32px;">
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
  <tr><td class="pp-gutter" style="padding:36px 40px 32px;">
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
  <tr><td class="pp-gutter" style="padding:36px 40px 32px;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">BVN Verified Successfully</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, your Bank Verification Number (BVN) has been confirmed. Your account is now upgraded to <strong>Tier 1</strong>.
    </p>
    <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#047857;">Your new capabilities:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#047857;line-height:1.8;">
        <li>Dedicated NUBAN bank account numbers generated</li>
        <li>Receive unlimited inbound bank transfers</li>
        <li>Daily transfer limit increased to ₦300,000</li>
      </ul>
    </div>
  </td></tr>`);
}

export function bvnFailedEmailHtml(firstName: string, reason?: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">BVN Verification Failed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, we were unable to verify your BVN at this time.
    </p>${reason ? `<div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:10px;padding:14px 18px;margin-bottom:24px;"><p style="margin:0;font-size:13px;color:#B91C1C;">Reason: ${reason}</p></div>` : ""}
    <p style="margin:0 0 24px;font-size:14px;color:#6b7280;line-height:1.6;">Please double-check that your BVN matches the details on your PulsePay profile (full name and date of birth). You can try again from the <strong>Profile → KYC Verification</strong> section.
    </p>
  </td></tr>`);
}

export function ninVerifiedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">NIN Verified — Tier 2 Unlocked!</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, your National Identification Number (NIN) has been verified. You're now a <strong>Tier 2</strong> account holder.
    </p>
    <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#047857;">Tier 2 benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#047857;line-height:1.8;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">NIN Verification Failed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, we could not verify your NIN. ${reason ? `Reason: ${reason}.` : ""} Please ensure the NIN you provided exactly matches your NIMC records, then try again.
    </p>
  </td></tr>`);
}

export function kycDocReceivedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">Documents Received — Under Review</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, we've received your identity documents for <strong>Tier 3 verification</strong>. Our compliance team will review them within <strong>1–3 business days</strong>.
    </p>
    <div style="background:#F3F4F6;border:1px solid #E5E7EB;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#151A21;line-height:1.6;">
        <strong>What happens next?</strong><br>You'll receive an email as soon as our team completes the review — usually within 1 business day. No action is required from you right now.
      </p>
    </div>
  </td></tr>`);
}

export function kycApprovedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">Account Upgraded to Premium (Tier 3)</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, your identity documents have been reviewed and approved. Your account is now a <strong>Premium (Tier 3)</strong> account!
    </p>
    <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#047857;">Premium benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#047857;line-height:1.8;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">Your details have been updated</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${firstName}, we have reviewed and applied the change you asked for.
    </p>
    <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#047857;">What changed</p>
      <p style="margin:0;font-size:14px;color:#047857;line-height:1.7;">${summary}</p>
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">We could not make that change</h1>
    <p style="margin:0 0 16px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, we reviewed your request to change the following and were not able to approve it:
    </p>
    <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:16px 20px;margin-bottom:16px;">
      <p style="margin:0;font-size:14px;color:#374151;line-height:1.7;">${summary}</p>
    </div>
    <div style="background:#fffbeb;border:1px solid #FDE68A;border-radius:12px;padding:16px 20px;margin-bottom:24px;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Document Review — Additional Action Required</h1>
    <p style="margin:0 0 16px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, unfortunately we were unable to approve your Tier 3 document submission. Here's the feedback from our compliance team:
    </p>
    <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#B91C1C;line-height:1.6;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">Bank Deposit Received</h1>${amountBadge("Amount Credited", formatNaira(amount), "#16a34a")}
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">Virtual Card Funded</h1>${amountBadge("Amount Loaded", formatMoney(amount, currency), "#7c3aed")}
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">Card payment</h1>${amountBadge("Amount Charged", formatMoney(amount, currency), "#B91C1C")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Merchant", merchant)}
      ${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${detailRow("Reference", reference)}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Approved")}
    </table>
    <div style="background:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;padding:14px 18px;margin-top:24px;">
      <p style="margin:0;font-size:13px;color:#92400E;">Not you? Contact support immediately to freeze your card.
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your virtual card is ready</h1>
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">We couldn't create your card — you've been refunded</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Your virtual card could not be created, so we have returned the full amount to your
      PulsePay wallet. You have not been charged anything.
    </p>${amountBadge("Refunded to Your Wallet", formatNaira(refundedNgn), "#16a34a", "linear-gradient(135deg,#16a34a 0%,#22c55e 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Wallet Balance", formatNaira(newBalance))}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Refunded in full")}
    </table>${
      reason
        ? `<div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:14px;color:#B91C1C;line-height:1.6;"><strong>What went wrong:</strong>${escapeHtml(reason)}</p>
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <div style="display:inline-block;background:#FFFBEB;border:1px solid #FDE68A;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#92400E;text-transform:uppercase;letter-spacing:0.05em;">Card Paused</span>
    </div>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">We've paused your card to stop further fees</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">A payment on your card ending <strong>${cardLast4}</strong> was declined because the card
      balance was too low. Each declined attempt carries a fee, and a merchant will usually keep
      retrying — so we paused the card to stop that happening again.
    </p>
    <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#047857;line-height:1.6;">
        <strong>Your money is safe.</strong>Nothing has been taken from your PulsePay wallet or
        your card balance${cardBalanceUsd === undefined ? "" : ` of $${parseFloat(String(cardBalanceUsd)).toFixed(2)}`},
        and your account is working normally.
      </p>
    </div>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">${detailRow("Card", `•••• •••• •••• ${cardLast4}`)}
      ${detailRow("Paused", formatDate())}
      ${detailRow("Reason", "Declined payment — low card balance")}
    </table>
    <p style="margin:0 0 24px;font-size:15px;color:${BRAND.ink};line-height:1.6;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your card is active again</h1>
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <div style="display:inline-block;background:#FEF2F2;border:1px solid #FECACA;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#B91C1C;text-transform:uppercase;letter-spacing:0.05em;">Payment Declined</span>
    </div>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">A payment on your card was declined</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">${merchant ? `<strong>${escapeHtml(merchant)}</strong> tried to charge` : "A payment was attempted on"}
      your card ending <strong>${cardLast4}</strong> and it was declined because the card balance
      was too low. The card network charges a fee for a declined attempt, which has been
      ${charged ? "taken from your wallet" : "added to your account"}.
    </p>${amountBadge(charged ? "Decline Fee Charged" : "Decline Fee Owed", formatNaira(feeNgn), "#B91C1C", "linear-gradient(135deg,#B91C1C 0%,#ef4444 100%)")}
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
        : `<div style="background:#fffbeb;border:1px solid #FDE68A;border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:14px;color:#92400E;line-height:1.6;">Your wallet balance could not cover this fee, so it is recorded as outstanding. It will be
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 20px;font-size:22px;font-weight:700;color:${BRAND.ink};line-height:1.35;">${heading}</h1>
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
  /** The address a customer replies to in order to opt out. The fallback. */
  unsubscribeAddress: string;
  /**
   * A one-click unsubscribe URL for THIS recipient, if one could be signed.
   *
   * Preferred over the address when present. The owner asked for a standalone link twice, and the
   * argument for allowing this one https link — the only one in the entire email layer besides the
   * two expiring credential links — is set out in `email/broadcastUnsubscribe.ts`: clicking a forged
   * copy of it does nothing worse than unsubscribing you, and Gmail/Yahoo one-click requires it.
   *
   * Optional, so a preview render (which has no recipient) and a deployment with no signing key both
   * degrade to the mailto rather than emitting a link that 404s.
   */
  unsubscribeUrl?: string | null;
  preheader?: string;
}): string {
  const { heading, bodyText, unsubscribeAddress, unsubscribeUrl, preheader } = opts;
  const bodyHtml = broadcastBodyToHtml(bodyText);

  /*
   * ── THE UNSUBSCRIBE BLOCK THIS FUNCTION USED TO DRAW IS GONE ─────────────────
   *
   * It was a paragraph in the BODY, above the shared footer, which said: "You are receiving this
   * announcement because you have a PulsePay account. To stop receiving announcements, email
   * support@pulsepay.com.ng with the subject 'Unsubscribe'. Alerts about your account and your money
   * will continue."
   *
   * Underneath it the shared footer then said "Questions? Email support@pulsepay.com.ng." So the
   * support address was printed twice, three sentences apart, and on an announcement — where the
   * body is often two lines — that made the footer most of the message. It is the reason this
   * template looked untouched by the design work: the shell around it had changed, and the bulk of
   * what was on screen had not.
   *
   * The route is not lost, it moved. `shell()` takes `unsubscribeMailto` and the footer renders a
   * three-word `Unsubscribe` link in its legal part, so there is exactly one support address and one
   * unsubscribe control in the message. `?subject=Unsubscribe` is preserved because the inbox that
   * receives these filters on it.
   *
   * Passing it here is also what keeps the rule enforceable: the footer grows an unsubscribe ONLY
   * when a caller asks for one, and this is the only caller that does. A receipt has nothing to
   * unsubscribe from, and offering the control on one implies a customer can switch off being told
   * their money moved.
   */
  return emailWrapper(
    `
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 20px;font-size:22px;font-weight:700;color:${BRAND.ink};line-height:1.35;">${heading}</h1>
    <div style="font-size:15px;color:#374151;line-height:1.7;">
      ${bodyHtml}
    </div>
  </td></tr>`,
    preheader ?? stripTags(bodyHtml).slice(0, 140),
    /*
     * The hosted link when we have one, the mailto otherwise. One control either way — the footer
     * renders whatever this is as a single "Unsubscribe" word, so the customer's experience does not
     * depend on which it turned out to be.
     */
    unsubscribeUrl ?? `mailto:${unsubscribeAddress}?subject=Unsubscribe`,
  );
}

export function lowFloatAlertEmailHtml(opts: {
  adminName: string;
  currentBalance: number;
  threshold: number;
}): string {
  const { adminName, currentBalance, threshold } = opts;
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#B91C1C;text-align:center;">LOW PROVIDER FLOAT — ACTION REQUIRED</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${adminName}, the corporate card provider float balance has dropped below your alert threshold.
    </p>
    <div style="background:#FEF2F2;border:2px solid #fca5a5;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Current Balance", `$${currentBalance.toFixed(2)}`)}
        ${detailRow("Alert Threshold", `$${threshold.toFixed(2)}`)}
        ${detailRow("Shortfall", `$${(threshold - currentBalance).toFixed(2)}`)}
        ${detailRow("Time Detected", formatDate())}
      </table>
    </div>
    <p style="margin:0 0 24px;font-size:14px;color:#B91C1C;font-weight:600;text-align:center;">Top up the provider float immediately to prevent user card transactions from failing!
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#92400E;text-align:center;">Ledger Discrepancy Detected</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;text-align:center;">Hi ${adminName}, the nightly reconciliation engine for <strong>${date}</strong> has detected mismatches between gateway settlements and wallet records.
    </p>
    <div style="background:#FFFBEB;border:2px solid #FDE68A;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Discrepancies Found", discrepancyCount.toString())}
        ${detailRow("Total Mismatch Amount", formatNaira(discrepancyAmountNgn))}
        ${detailRow("Date Detected", date)}
      </table>
    </div>
  </td></tr>`);
}

export function adminInviteEmailHtml(opts: { inviterName: string; email: string; role: string; inviteLink: string; expiresIn: string }): string {
  const { inviterName, email, role, inviteLink, expiresIn } = opts;
  /*
   * ── THE LAST TEMPLATE THAT HAND-ROLLED ITS OWN DOCUMENT ─────────────────────
   *
   * This was a complete second design system in one function, and it had drifted furthest of anything
   * in the layer:
   *
   *   • A **navy `#1e2d4a` masthead** with a `Pulse<span>Pay</span>` wordmark whose span was
   *     **periwinkle `#818cf8`** — both from a palette the product retired two rethemes ago. The
   *     retired-colour sweep in `brand-consistency.test.ts` exempts `email.ts` so its own docblocks
   *     can quote the old hexes, and that exemption is what let these survive as live CSS.
   *   • A `.cta:hover{background:#4338ca}` — an indigo hover, from the same dead palette, in a
   *     `<style>` block most clients strip and on a pseudo-class email clients do not support.
   *   • Its own `-apple-system` font stack, its own `max-width:520px` (a third width), an `<h2>` as
   *     the only heading, `#0f172a` for ink, and a third footer variant carrying none of the
   *     anti-phishing wording every other email ends with.
   *   • No preheader, so the inbox preview read "PulsePay" like everything else.
   *
   * Now the shared shell. The invitation link is one of the two anchors the link policy permits — it
   * is the entire function of the message — and it goes through the shared button, so it finally
   * carries `bgcolor` and is visible in Outlook.
   *
   * Every interpolated value is escaped. `inviterName` is an admin's display name and `email` is a
   * typed address; both reached the markup raw.
   */
  const roleName = role === "super_admin" ? "Super Administrator" : "Administrator";
  const roleBadge = role === "super_admin" ? "Super admin" : "Admin";
  return emailWrapper(
    section(
      pillRow(`${roleBadge} invitation`, "neutral") +
        headline("You have been invited to the Admin Console") +
        paragraph(
          `<strong>${escapeHtml(inviterName)}</strong> has invited <strong>${escapeHtml(email)}</strong> ` +
            `to join the PulsePay Admin Console as a <strong>${escapeHtml(roleName)}</strong>.`,
          { html: true },
        ) +
        paragraph("Use the button below to set your password and activate the account.") +
        ctaButton(inviteLink, "Accept invitation") +
        securityNotice(
          `This invitation expires in ${escapeHtml(expiresIn)}. If you were not expecting it, ignore ` +
            `this email — no account will be created.`,
        ),
    ),
    `${roleBadge} invitation to the PulsePay Admin Console — expires in ${expiresIn}`,
  );
}

export function loginAlertEmailHtml(firstName: string, userAgent: string, ip: string, time: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Security alert", "caution")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">New Login Detected</h1>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, we noticed a new sign-in to your PulsePay account.</p>
    <div style="background:#FFFBEB;border:2px solid #FDE68A;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Password updated", "positive")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Password Changed Successfully</h1>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, your PulsePay password was successfully changed.</p>
    <div style="background:#ECFDF5;border:2px solid #A7F3D0;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Changed At", time)}
        ${detailRow("Method", method)}
      </table>
    </div>
    <p style="margin:0 0 16px;color:#6b7280;font-size:14px;line-height:1.6;">If you did not make this change, please contact our support team immediately to secure your account. We recommend enabling two-factor authentication for added security.</p>
  </td></tr>`);
}

export function accountLockedEmailHtml(firstName: string, reason: string, until: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Account locked", "critical")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:#B91C1C;">Account Temporarily Locked</h1>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, your PulsePay account has been temporarily locked for your security.</p>
    <div style="background:#FEF2F2;border:2px solid #FECACA;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Debit alert", "neutral")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Money left your wallet</h1>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, a debit has been made on your PulsePay wallet.</p>${amountBadge("Amount Debited", formatNaira(amount), "#B91C1C", "linear-gradient(135deg,#B91C1C 0%,#ef4444 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", time || formatDate())}
    </table>
    <div style="background:#fffbeb;border:1px solid #FDE68A;border-radius:8px;padding:14px 18px;margin-bottom:16px;">
      <p style="margin:0;font-size:13px;color:#92400E;line-height:1.5;">
        <strong>Didn&rsquo;t authorise this?</strong> If you did not make this transaction, please contact our support team immediately or freeze your account from the app.
      </p>
    </div>
  </td></tr>`);
}

export function creditAlertEmailHtml(opts: { firstName: string; amount: number; description: string; newBalance: number; time?: string }): string {
  const { firstName, amount, description, newBalance, time } = opts;
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Credit alert", "positive")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Money came into your wallet</h1>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, your PulsePay wallet has been credited.</p>${amountBadge("Amount Credited", formatNaira(amount), "#16a34a", "linear-gradient(135deg,#16a34a 0%,#22c55e 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", time || formatDate())}
    </table>
    <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:8px;padding:14px 18px;margin-bottom:16px;">
      <p style="margin:0;font-size:13px;color:#047857;line-height:1.5;">
        <strong>Not expecting this credit?</strong>If you are unsure about this transaction, please contact our support team for clarification.
      </p>
    </div>
  </td></tr>`);
}

export function largeTxAlertEmailHtml(opts: { firstName: string; amount: number; type: "debit" | "credit"; description: string; newBalance: number }): string {
  const { firstName, amount, type, description, newBalance } = opts;
  const solid = type === "debit" ? "#B91C1C" : "#16a34a";
  const gradient =
    type === "debit"
      ? "linear-gradient(135deg,#B91C1C 0%,#ef4444 100%)"
      : "linear-gradient(135deg,#16a34a 0%,#22c55e 100%)";
  const label = type === "debit" ? "Large Debit" : "Large Credit";
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    <!--
      Two emoji lived here as HTML ENTITIES — "&#x26A0;&#xFE0F;" in the pill and
      "&#9888;&#65039;" in the heading — which is why the sweep that removed emoji from
      these templates did not find them: a character-class scan over the source sees
      ampersands and digits, not a warning sign. The pill's own amber and the word
      "Large Transaction" already say what the glyph said.
    -->
    ${pillRow("Large transaction", "caution")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Please confirm this transaction</h1>
    <p style="margin:0 0 24px;color:#6b7280;font-size:15px;">Hi ${firstName}, a large transaction occurred on your account. Please verify this was authorised by you.</p>${amountBadge(label, formatNaira(amount), solid, gradient)}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", formatDate())}
    </table>
    <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:8px;padding:14px 18px;margin-bottom:20px;">
      <p style="margin:0;font-size:13px;color:#B91C1C;line-height:1.5;">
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
    const amountColor = incoming ? "#16a34a" : "#B91C1C";
    const dateStr = t.createdAt ? new Date(t.createdAt as string).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" }) : "";
    const statusLabel = (t.status || "completed").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    return `<tr style="border-bottom:1px solid ${BRAND.line};">
      <td style="padding:12px 8px;font-size:12px;color:#6b7280;text-align:center;">${i + 1}</td>
      <td style="padding:12px 8px;font-size:12px;color:#374151;">${dateStr}</td>
      <td style="padding:12px 8px;font-size:12px;color:#374151;font-weight:500;">${formatTxType(t.type)}</td>
      <td style="padding:12px 8px;font-size:12px;color:#6b7280;">${t.note || "-"}</td>
      <td style="padding:12px 8px;font-size:13px;color:${amountColor};font-weight:700;text-align:right;">${sign}${formatNaira(amt)}</td>
      <td style="padding:12px 8px;font-size:11px;text-align:center;">
        <span style="display:inline-block;padding:2px 8px;border-radius:12px;background:${statusLabel.toLowerCase() === "completed" || statusLabel.toLowerCase() === "success" ? "#dcfce7" : "#FFFBEB"};color:${statusLabel.toLowerCase() === "completed" || statusLabel.toLowerCase() === "success" ? "#047857" : "#92400E"};font-weight:600;font-size:10px;text-transform:uppercase;">${statusLabel}</span>
      </td>
    </tr>`;
  }).join("");

  const emptyState = `<tr><td colspan="6" style="padding:40px 8px;text-align:center;color:#9ca3af;font-size:14px;">No transactions found for this period.</td></tr>`;

  const content = `
  <tr><td class="pp-gutter" style="padding:40px 40px 24px;">
    ${pillRow("Account statement", "neutral")}
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Statement for ${monthName} ${year}</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6b7280;line-height:1.6;">Hi ${firstName}, here is your account statement for the requested period.
    </p>

    <!-- Account details -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;background:#F3F4F6;border-radius:10px;padding:4px;">
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;">Account Holder</td>
        <td style="padding:12px 16px;font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;">${firstName}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #E5E7EB;">Email</td>
        <td style="padding:12px 16px;font-size:13px;color:${BRAND.ink};text-align:right;border-top:1px solid #E5E7EB;">${accountEmail}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #E5E7EB;">Period</td>
        <td style="padding:12px 16px;font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;border-top:1px solid #E5E7EB;">${monthName} ${year}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #E5E7EB;">Generated</td>
        <td style="padding:12px 16px;font-size:13px;color:${BRAND.ink};text-align:right;border-top:1px solid #E5E7EB;">${formatDate()}</td>
      </tr>
    </table>

    <!-- Summary badges -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        <td width="33%" style="padding:0 4px 0 0;">
          <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#047857;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Total Credits</div>
            <div style="font-size:16px;font-weight:800;color:#16a34a;">${formatNaira(totalCredits)}</div>
          </div>
        </td>
        <td width="33%" style="padding:0 4px;">
          <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#B91C1C;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Total Debits</div>
            <div style="font-size:16px;font-weight:800;color:#B91C1C;">${formatNaira(totalDebits)}</div>
          </div>
        </td>
        <td width="33%" style="padding:0 0 0 4px;">
          <div style="background:#F3F4F6;border:1px solid #E5E7EB;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#151A21;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Net Change</div>
            <div style="font-size:16px;font-weight:800;color:${netChange >= 0 ? "#16a34a" : "#B91C1C"};">${netChange >= 0 ? "+" : "-"}${formatNaira(Math.abs(netChange))}</div>
          </div>
        </td>
      </tr>
    </table>

    <!-- Transactions table -->
    <div style="border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
        <thead>
          <tr style="background:#F3F4F6;">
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
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Closure scheduled", "caution")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your account is scheduled to close</h1>
    <p style="margin:0 0 20px;color:#6b7280;font-size:15px;">Hi ${firstName}, we received a request to close your PulsePay account.
      It will remain open until <strong style="color:${BRAND.ink};">${effectiveDate}</strong>.
    </p>
    <div style="background:#FEF2F2;border:2px solid #FECACA;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#B91C1C;">Didn't ask for this?</p>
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Vault withdrawal on its way</h1>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;line-height:1.6;">We've started a withdrawal from your <strong style="color:${BRAND.ink};">${escapeHtml(vaultName)}</strong> vault.
      It will reach your wallet in about <strong style="color:${BRAND.ink};">${holdMinutes} minutes</strong> — around ${escapeHtml(arrivesAt)}.
    </p>${amountBadge("Arriving in your wallet", formatNaira(net), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount taken from vault", formatNaira(gross))}
      ${penalty > 0 ? detailRow("Early-break penalty", `− ${formatNaira(penalty)}`) : ""}
      ${detailRow("You'll receive", formatNaira(net))}
      ${detailRow("Requested", formatDate())}
      ${detailRow("Expected arrival", escapeHtml(arrivesAt))}
    </table>
    <div style="background:#FEF2F2;border:2px solid #FECACA;border-radius:12px;padding:20px 24px;margin:24px 0 0;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#B91C1C;">Didn't do this? You can still stop it.</p>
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your vault money has arrived</h1>${amountBadge("Credited to your wallet", formatNaira(net), "#16a34a")}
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
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Vault withdrawal cancelled</h1>
    <p style="margin:0 0 4px;font-size:15px;color:#6b7280;line-height:1.6;">${bySupport
        ? "Our support team stopped this withdrawal before it was paid out."
        : "You stopped this withdrawal before it was paid out."}
      Nothing left your vault and no penalty was charged.
    </p>${amountBadge("Back in your vault", formatNaira(gross), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount restored", formatNaira(gross))}
      ${detailRow("Cancelled", formatDate())}
      ${detailRow("Penalty charged", "None")}
    </table>${bySupport ? `<div style="background:#FEF2F2;border:2px solid #FECACA;border-radius:12px;padding:20px 24px;margin:24px 0 0;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#B91C1C;">Why did support stop it?</p>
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
 * The customer's name and address come from the database, where they are whatever the customer
 * typed. Interpolating them raw into HTML lets a name containing `<img onerror=...>` become markup in
 * whatever renders the message — including the support inbox and any admin view that displays a sent
 * email.
 *
 * Now the shared implementation from `components.ts`, which had an identical private copy. Two
 * escapers is one escaper that can fall behind the other, and this one is a security control.
 */
const escapeHtml = escapeHtmlShared;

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
  /*
   * ── THIS TEMPLATE BUILT ITS OWN SHELL, AND ITS OWN FOURTH FOOTER ─────────────
   *
   * It was a hand-rolled `<div>` document: a `#B44430` header bar of its own, a 560px card where
   * every other message is 600px, `-apple-system` instead of the shared font stack, and a footer
   * reading "PulsePay NG · RC: 9753253 / ENICEHQ, Abuja, Nigeria · info@pulsepay.com.ng ·
   * pulsepay.com.ng".
   *
   * That footer is the reason this is being changed rather than left alone. It pointed customers at
   * a DIFFERENT support address from every other email PulsePay sends, so "which address do I write
   * to" had two answers depending on which message a customer happened to still have. `info@` is a
   * real mailbox — `security-email-sender.test.ts` records that support staff work out of it — but
   * one of the two had to be the published one, and the footer specification names `support@`.
   *
   * It also had no anti-phishing line at all. A statement email carries an attachment and names the
   * customer's account number, which makes it the most worthwhile message in the set to forge, and
   * it was the one message that never told the recipient what PulsePay would never ask them for.
   *
   * `premium-receipts.test.ts` already had this template on record as the one that "used to build
   * its own" masthead and escaped a shared check by doing so. Same cause, one layer out.
   *
   * The RC number STAYS, and moves into the body rather than going with the footer. Dropping it was
   * the first attempt and `statement-api-contract.test.ts` was right to fail it: "the registration
   * number stays: it is what identifies the company". This is the covering note for a document a
   * customer hands to a landlord or an embassy, so the registered identity is part of THIS message's
   * purpose rather than boilerplate — which is exactly why it is template content and not something
   * the global footer should carry on all 46 templates. The registered address does go, because
   * `ISSUER` carries it on the PDF, which is the artefact a third party actually reads.
   */
  return emailWrapper(
    `
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    ${statusPill("Statement of account", "debit")}
    <h1 class="pp-h1" style="margin:16px 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your statement is attached</h1>
    <p style="margin:0 0 20px;color:#374151;font-size:14px;line-height:1.6">Hi ${escapeHtml(opts.customerName)}, your statement of account for <strong>${escapeHtml(opts.periodLabel)}</strong> is attached
      as a PDF.${opts.accountNumber ? ` It covers account ${escapeHtml(opts.accountNumber)}.` : ""}
    </p>
    <p style="margin:0 0 20px;color:#374151;font-size:14px;line-height:1.6">It lists every transaction for the period, your opening and closing balances,
      and a verification code anyone you give it to can check against our records.
    </p>
    <p style="margin:0 0 16px;color:#6B7280;font-size:12px;line-height:1.6">You requested this statement in the PulsePay app, and we sent it only to the
      email address registered on your account. If anything on it looks wrong,
      contact us through Support in the app.
    </p>
    <p style="margin:0;color:#6B7280;font-size:11px;line-height:1.6">PulsePay NG &middot; RC: 9753253</p>
  </td></tr>`,
    `Your PulsePay statement for ${opts.periodLabel} is attached`,
  );
}
