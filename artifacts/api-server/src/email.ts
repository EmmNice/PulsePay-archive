import { maskAccountNumber } from "./piiMask.js";
import { isNotABankName } from "./transfers/bankName.js";
import { EMAIL_BRAND as EMAIL_BRAND_TOKENS, type ToneName } from "./email/theme.js";
import {
  amountPanel,
  blockLabel,
  receiptFacts,
  receiptHeading,
  receiptSummary,
  button as ctaButton,
  closingNote,
  codePanel,
  escapeHtml as escapeHtmlShared,
  headline,
  infoRow,
  internalAlert,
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

export { EMAIL_BRAND } from "./email/theme.js";

const BRAND = EMAIL_BRAND_TOKENS;

function emailWrapper(content: string, preheader?: string, unsubscribeMailto?: string): string {
  return shell(content, { preheader, unsubscribeMailto });
}

function amountBadge(label: string, amount: string, _solid?: string, _gradient?: string): string {
  return amountPanel(label, amount);
}

function detailRow(label: string, value: string, mono = false): string {
  return infoRow(label, value, { mono, html: true, rawLabel: true });
}

type PillTone = "credit" | "debit" | "pending" | "failed";
const PILL_TONES: Record<PillTone, ToneName> = {
  credit: "positive",
  debit: "neutral",
  pending: "caution",
  failed: "critical",
};
function statusPill(label: string, tone: PillTone): string {
  return pill(label, PILL_TONES[tone]);
}

export { customerReference } from "./transactions/customerReference.js";
import { customerReference } from "./transactions/customerReference.js";

function receiptDetails(opts: {
  reference: string;
  when: string;
  recipientName?: string | null;
  recipientLabel?: string;
  recipientBank?: string | null;
  recipientAccountNumber?: string | null;
  item?: string | null;
  note?: string | null;
  fee?: string | null;
  status: { label: string; tone: PillTone };
  balanceLabel?: string;
  balance?: string | null;
}): string {
  const masked = maskAccountNumber(opts.recipientAccountNumber ?? null);
  const recipientBank = isNotABankName(opts.recipientBank) ? null : opts.recipientBank!;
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
}


/**
 * Every money email, laid out like a receipt: "Receipt from PulsePay" and its number, the amount,
 * date and payment method side by side, a SUMMARY box with the line items and the total, then the
 * details, and where to ask about it.
 */
function receiptEmail(opts: {
  /** Omitted when there is no real reference yet, rather than printing a made-up one. */
  number: string | null;
  facts: Array<[string, string]>;
  lines: Array<[string, string]>;
  total: [string, string];
  details?: string;
  extra?: string;
  note?: string;
  preheader?: string;
}): string {
  return emailWrapper(
    `
  <tr><td class="pp-gutter" style="padding:32px 40px 32px;">
    ${receiptHeading("Receipt from PulsePay", opts.number)}
    ${receiptFacts(opts.facts)}
    ${receiptSummary(opts.lines, opts.total)}${opts.extra ?? ""}
    ${opts.details ? `${blockLabel("Details")}${opts.details}` : ""}
    ${opts.note ? `<p style="margin:16px 0 0;font-size:13px;color:#667085;line-height:1.6;">${opts.note}</p>` : ""}
  </td></tr>`,
    opts.preheader,
  );
}

const WALLET = "PulsePay wallet";

export function formatNaira(amount: number | string): string {
  return `₦${parseFloat(String(amount)).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDate(at: Date = new Date()): string {
  return at.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

export function guestTicketAlertEmailHtml(opts: {
  fromEmail: string;
  type: string;
  subject: string;
  message: string;
}): string {
  const { fromEmail, type, subject, message } = opts;
  const badgeColors: Record<string, string> = {
    info: BRAND.coral, success: "#067647", warning: "#93370D", alert: "#B42318",
  };
  const badgeColor = badgeColors[type] ?? BRAND.coral;
  const typeLabel = type.charAt(0).toUpperCase() + type.slice(1);
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    ${pillRow("New external support ticket", "caution")}
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Landing Page Contact Received</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">A visitor submitted a message from the PulsePay landing page. This user may not have a registered account.
      Just hit <strong>Reply</strong> to respond to them directly.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;color:#667085;">From</td>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;">
          <a href="mailto:${fromEmail}" style="color:${BRAND.coralInk};text-decoration:none;">${fromEmail}</a>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;color:#667085;">Priority</td>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};text-align:right;">
          <span style="display:inline-block;padding:3px 10px;background:${badgeColor};color:#ffffff;border-radius:20px;font-size:11px;font-weight:700;text-transform:uppercase;">${typeLabel}</span>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;color:#667085;">Subject</td>
        <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;">${subject}</td>
      </tr>
    </table>
    <div style="background:#F2F4F7;border:1px solid #E4E7EC;border-radius:12px;padding:20px 24px;margin-bottom:28px;">
      <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#98A2B3;text-transform:uppercase;letter-spacing:0.08em;">Message</p>
      <p style="margin:0;font-size:14px;color:#344054;line-height:1.7;white-space:pre-wrap;">${message}</p>
    </div>
    <div style="text-align:center;">
      <a href="mailto:${fromEmail}?subject=Re:%20Your%20message%20to%20PulsePay" style="display:inline-block;padding:13px 32px;background:${BRAND.coral};color:#ffffff;border-radius:10px;text-decoration:none;font-size:14px;font-weight:600;">Reply to ${fromEmail}
      </a>
    </div>
  </td></tr>`);
}

export function otpEmailHtml(firstName: string, code: string): string {
  return codeEmailHtml("EMAIL", firstName, code);
}

export type CodePurpose = "EMAIL" | "PHONE" | "PIN_RESET" | "PIN_CHANGE" | "PIN_CHANGE_SMS";

const CODE_COPY: Record<"EMAIL" | "PIN_RESET" | "PIN_CHANGE" | "SECURITY_RECOVERY", { title: string; body: string; ignore: string; preheader: string }> = {
  EMAIL: {
    title: "Verify your email address",
    body: "enter this code to confirm your email address and continue your PulsePay registration.",
    ignore: "If you did not create a PulsePay account, you can ignore this email.",
    preheader: "Your PulsePay verification code",
  },
  PIN_RESET: {
    title: "Reset your transaction PIN",
    body: "it looks like you are trying to reset your transaction PIN. Use the code below to set a new one.",
    ignore: "If you did not ask to reset your PIN, ignore this email and your PIN stays the same. Then change your password, in case someone else knows it.",
    preheader: "Your code to reset your transaction PIN",
  },
  PIN_CHANGE: {
    title: "Change your transaction PIN",
    body: "use the code below to confirm you are changing your transaction PIN.",
    ignore: "If you are not changing your PIN, ignore this email and your PIN stays the same.",
    preheader: "Your code to change your transaction PIN",
  },
  SECURITY_RECOVERY: {
    title: "Recover your locked account",
    body: "use the code below to continue recovering your PulsePay account from emergency lock.",
    ignore: "If you are not recovering your account, do not use this code and contact support@pulsepay.com.ng straight away. Your account stays locked.",
    preheader: "Your code to recover your account",
  },
};

/** A one-time code email, worded for what the code is for. */
export function codeEmailHtml(purpose: "EMAIL" | "PIN_RESET" | "PIN_CHANGE" | "SECURITY_RECOVERY", firstName: string, code: string): string {
  const c = CODE_COPY[purpose];
  return emailWrapper(
    section(
      headline(c.title) +
        lede(`Hi ${escapeHtml(firstName)}, ${c.body}`) +
        codePanel("Expires in 10 minutes", code) +
        securityNotice("Do not share this code with anyone. PulsePay will never ask you for it, by email, by phone or in the app.") +
        closingNote(c.ignore),
    ),
    c.preheader,
  );
}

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

export const WELCOME_EMAIL_SUBJECT = "Welcome to PulsePay";

export function welcomeEmailHtml(firstName: string): string {
  return emailWrapper(
    section(
      headline(`Welcome to PulsePay, ${firstName}`) +
        lede(
          `Your PulsePay registration is complete. PulsePay is operated by ${OPERATING_COMPANY}.`,
        ) +
        notice(
          "caution",
          "Open PulsePay and verify your BVN. After your identity is confirmed, we will request " +
            "your dedicated NGN account number. Until that account number appears in the app, " +
            "you cannot receive bank transfers or fund your PulsePay wallet by bank transfer. " +
            "USD cards require additional Tier 2 identity verification.",
          { title: "Your next step" },
        ) +
        securityNotice(
          "PulsePay will never ask you for your PIN, your password or a one-time code — by email, " +
            "by phone, or in a message. Nobody at PulsePay needs them.",
        ) +
        closingNote("We are glad you are here."),
    ),
    "Your PulsePay registration is complete — verify your BVN to get your account number",
  );
}

export function passwordResetEmailHtml(firstName: string, resetLink: string): string {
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

export function billPaidEmailHtml(opts: {
  firstName: string;
  type: string;
  amount: number;
  description: string;
  newBalance: number;
  token?: string | null;
  reference?: string | null;
  transactionId?: number | string | null;
}): string {
  const { type, amount, description } = opts;
  const tokenParts = parseMeterToken(opts.token);
  const when = formatDate();
  const tokenBlock = tokenParts.token
        ? `
    <div style="background:#FFFAEB;border:1px solid #FEDF89;border-radius:12px;padding:16px 20px;margin:0 0 20px;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#93370D;">Your meter token</p>
      <p style="margin:0;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:20px;font-weight:700;color:${BRAND.ink};word-break:break-all;line-height:1.4;">${tokenParts.token}</p>${
            tokenParts.bonus
              ? `
      <p style="margin:12px 0 0;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#93370D;">Bonus token</p>
      <p style="margin:0;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:20px;font-weight:700;color:${BRAND.ink};word-break:break-all;line-height:1.4;">${tokenParts.bonus}</p>`
              : ""
          }
      <p style="margin:8px 0 0;font-size:12px;color:#93370D;">Type ${tokenParts.bonus ? "these into your meter" : "this into your meter"} to load the units.</p>
    </div>`
        : tokenParts.placeholder
          ?
            `
    <div style="background:#FFFAEB;border:1px solid #FEDF89;border-radius:12px;padding:16px 20px;margin:0 0 20px;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#93370D;">Your meter token</p>
      <p style="margin:0;font-size:14px;color:${BRAND.ink};line-height:1.5;">Your payment went through, but the disco has not issued your token yet. It usually follows within a few minutes — we will send it as soon as it arrives. If it does not, contact support and quote this payment.</p>
    </div>`
          : "";
  return receiptEmail({
    number: opts.reference || opts.transactionId ? customerReference({ reference: opts.reference, transactionId: opts.transactionId }) : null,
    facts: [["Amount paid", formatNaira(amount)], ["Date paid", when], ["Payment method", WALLET]],
    lines: [[description || `${type} payment`, formatNaira(amount)]],
    total: ["Amount paid", formatNaira(amount)],
    extra: tokenBlock,
    details: `<table width="100%" cellpadding="0" cellspacing="0">${detailRow("Paid for", escapeHtml(`${type}`))}
      ${detailRow("Date &amp; time", escapeHtml(when))}
      ${detailRow("Status", "Successful")}
    </table>`,
    note: "If you did not authorise this transaction, please contact support immediately.",
    preheader: `${formatNaira(amount)} paid for ${escapeHtml(type)}`,
  });
}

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
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">Top up for ${name}</h1>${
      amountBadge("Top up at least", formatNaira(shortfall), "#93370D")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Subscription", name)}
      ${detailRow("Amount due", formatNaira(amount))}
      ${detailRow("Your balance", formatNaira(balance))}
      ${detailRow("Renews", formatDate(dueAt))}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#344054;line-height:1.7;">We will try to charge this automatically. If your wallet is short at that moment we will keep
      trying for up to ${retryWindowHours} hours, then pause the subscription so it stops asking.
      <strong>Nothing is locked or frozen</strong> if a payment cannot go through, and you can
      restart a paused subscription at any time.
    </p>
    <p style="margin:16px 0 0;font-size:13px;color:#98A2B3;line-height:1.6;">If you no longer want this subscription, you can pause or cancel it in the PulsePay app under
      Scheduled payments — you will not be charged again.
    </p>
  </td></tr>`);
}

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
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">${name} is paused</h1>${
      amountBadge("Could not collect", formatNaira(amount), "#667085")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Subscription", name)}
      ${detailRow("Attempts made", String(attempts))}
      ${detailRow("Tried over", `${windowHours} hours`)}
      ${detailRow("Status", "Paused — not cancelled")}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#344054;line-height:1.7;">
      <strong>Your account is not locked or restricted</strong>, no fee has been charged, and you do
      not owe anything. We simply stopped retrying so we were not asking repeatedly.
    </p>
    <p style="margin:16px 0 0;font-size:14px;color:#344054;line-height:1.7;">To start it again: open PulsePay, go to <strong>Scheduled payments</strong>, and tap
      <strong>Resume</strong>. Your amount and schedule are exactly as you left them — you will not
      need to set it up again.
    </p>
  </td></tr>`);
}

export function limitUpgradeApprovedEmailHtml(opts: {
  firstName: string;
  dailyNgn: number;
  perTxnNgn: number;
}): string {
  const { firstName, dailyNgn, perTxnNgn } = opts;
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">You are now Ultimate</h1>${amountBadge("New daily limit", formatNaira(dailyNgn), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Daily transfer limit", formatNaira(dailyNgn))}
      ${detailRow("Per transaction", formatNaira(perTxnNgn))}
      ${detailRow("Maximum balance", "No limit")}
      ${detailRow("Effective", "Immediately")}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#344054;line-height:1.7;">Your new limits are active now — there is nothing further to do and no need to sign in
      again. Larger payments may still be reviewed individually, which is normal for accounts
      at this level and is usually resolved the same day.
    </p>
    <p style="margin:16px 0 0;font-size:13px;color:#98A2B3;line-height:1.6;">Keep your contact details current. We may need to reach you quickly about a large payment.
    </p>
  </td></tr>`);
}

export function limitUpgradeRejectedEmailHtml(opts: { firstName: string; reason: string }): string {
  const { firstName, reason } = opts;
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">About your limit upgrade request</h1>
    <p style="margin:0 0 20px;font-size:14px;color:#344054;line-height:1.7;">We were not able to approve a high-volume limit upgrade on this occasion.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Reason", reason || "Additional verification required")}
    </table>
    <p style="margin:24px 0 0;font-size:14px;color:#344054;line-height:1.7;">
      <strong>Your account and your current limits are unchanged.</strong>You can keep using
      PulsePay exactly as before, and you are welcome to apply again once the point above has
      been addressed.
    </p>
  </td></tr>`);
}

export function transferSentEmailHtml(opts: {
  firstName: string;
  amount: number;
  recipientName: string;
  note: string;
  newBalance: number;
  transactionId?: number | string | null;
  reference?: string | null;
}): string {
  const { amount, recipientName, note, transactionId, reference } = opts;
  const ref = customerReference({ reference, transactionId });
  const when = formatDate();
  return receiptEmail({
    number: ref,
    facts: [["Amount sent", formatNaira(amount)], ["Date sent", when], ["Payment method", WALLET]],
    lines: [[`Transfer to ${recipientName}`, formatNaira(amount)], ["Fee", formatNaira(0)]],
    total: ["Amount sent", formatNaira(amount)],
    details: receiptDetails({
      reference: ref,
      when,
      recipientName,
      note,
      status: { label: "Completed", tone: "debit" },
    }),
    note: "If you did not authorise this transfer, contact support immediately.",
    preheader: `${formatNaira(amount)} sent to ${escapeHtml(recipientName)}`,
  });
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
  const { amount, senderName, note, transactionId, reference } = opts;
  const ref = customerReference({ reference, transactionId });
  const when = formatDate();
  return receiptEmail({
    number: ref,
    facts: [["Amount received", formatNaira(amount)], ["Date received", when], ["Paid into", WALLET]],
    lines: [[`From ${senderName}`, formatNaira(amount)]],
    total: ["Amount received", formatNaira(amount)],
    details: receiptDetails({
      reference: ref,
      when,
      recipientName: senderName,
      recipientLabel: "From",
      note,
      status: { label: "Credited", tone: "credit" },
    }),
    preheader: `${formatNaira(amount)} received from ${escapeHtml(senderName)}`,
  });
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
  const { amount, fee, accountName, bankName, accountNumber, narration } = opts;
  const { transactionId, reference } = opts;
  const ref = customerReference({ reference, transactionId });
  const when = formatDate();
  return receiptEmail({
    number: ref,
    facts: [["Amount sent", formatNaira(amount)], ["Date sent", when], ["Payment method", WALLET]],
    lines: [[`Transfer to ${accountName}`, formatNaira(amount)], ["Fee", formatNaira(fee)]],
    total: ["Total debited", formatNaira(amount + fee)],
    details: receiptDetails({
      reference: ref,
      when,
      recipientName: accountName,
      recipientBank: bankName,
      recipientAccountNumber: accountNumber,
      note: narration,
      fee: formatNaira(fee),
      status: { label: "Sent", tone: "debit" },
    }),
    note: "Transfers usually arrive within 5&ndash;10 minutes. Contact support if it has not arrived after 24 hours.",
    preheader: isNotABankName(bankName)
      ? `${formatNaira(amount)} sent to ${escapeHtml(accountName)}`
      : `${formatNaira(amount)} sent to ${escapeHtml(accountName)} &middot; ${escapeHtml(bankName)}`,
  });
}

export function bvnVerifiedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">BVN Verified Successfully</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${escapeHtml(firstName)}, your Bank Verification Number (BVN) has been confirmed. Your identity is now verified to <strong>Tier 1</strong>.
    </p>
    <div style="background:#ECFDF3;border:1px solid #ABEFC6;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#067647;">Your account number is next</p>
      <p style="margin:0;font-size:14px;color:#067647;line-height:1.8;">We can now request your dedicated NGN account number. Check the PulsePay home screen. If it is not shown, tap the account-number message there to create or retry it.</p>
    </div>
    <p style="margin:0;font-size:13px;color:#667085;line-height:1.6;text-align:center;">Your current transfer and wallet limits are always shown in the app. USD cards require Tier 2 verification with a government ID.</p>
  </td></tr>`);
}

export function bvnFailedEmailHtml(firstName: string, reason?: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">BVN Verification Failed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${firstName}, we were unable to verify your BVN at this time.
    </p>${reason ? `<div style="background:#FEF3F2;border:1px solid #FECDCA;border-radius:10px;padding:14px 18px;margin-bottom:24px;"><p style="margin:0;font-size:13px;color:#B42318;">Reason: ${reason}</p></div>` : ""}
    <p style="margin:0 0 24px;font-size:14px;color:#667085;line-height:1.6;">Please double-check that your BVN matches the details on your PulsePay profile (full name and date of birth). You can try again from the <strong>Profile → KYC Verification</strong> section.
    </p>
  </td></tr>`);
}

export function ninVerifiedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">NIN Verified — Tier 2 Unlocked!</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${firstName}, your National Identification Number (NIN) has been verified. You're now a <strong>Tier 2</strong> account holder.
    </p>
    <div style="background:#ECFDF3;border:1px solid #ABEFC6;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#067647;">Tier 2 benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#067647;line-height:1.8;">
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
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">Hi ${firstName}, we could not verify your NIN. ${reason ? `Reason: ${reason}.` : ""} Please ensure the NIN you provided exactly matches your NIMC records, then try again.
    </p>
  </td></tr>`);
}

export function kycDocReceivedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">Documents Received — Under Review</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${firstName}, we've received your identity documents for <strong>Tier 3 verification</strong>. Our compliance team will review them within <strong>1–3 business days</strong>.
    </p>
    <div style="background:#F2F4F7;border:1px solid #E4E7EC;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#101828;line-height:1.6;">
        <strong>What happens next?</strong><br>You'll receive an email as soon as our team completes the review — usually within 1 business day. No action is required from you right now.
      </p>
    </div>
  </td></tr>`);
}

export function kycApprovedEmailHtml(firstName: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">Account Upgraded to Premium (Tier 3)</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${firstName}, your identity documents have been reviewed and approved. Your account is now a <strong>Premium (Tier 3)</strong> account!
    </p>
    <div style="background:#ECFDF3;border:1px solid #ABEFC6;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#067647;">Premium benefits:</p>
      <ul style="margin:0;padding-left:20px;font-size:14px;color:#067647;line-height:1.8;">
        <li>Daily transfer limit up to ₦2,000,000</li>
        <li>Unlimited wallet balance</li>
        <li>Full access to all financial products</li>
        <li>Dedicated priority support</li>
      </ul>
    </div>
  </td></tr>`);
}

/**
 * Confirms an approved change of name or date of birth.
 *
 * `nameChanged` decides whether the card paragraph appears at all — it is meaningless for a date of
 * birth correction, and it must never be the old wording. That read "If you hold a PulsePay card, it
 * will be updated with your new name automatically", which is not true and cannot be made true: the
 * name is embossed when the card is made and the card provider has no rename operation, so an
 * existing card keeps the name it was made with until it is replaced. Telling a customer their card
 * will update, and then leaving the old name on it, is the kind of promise that arrives as a
 * complaint.
 */
export function profileChangeApprovedEmailHtml(
  firstName: string,
  summary: string,
  opts: {
    nameChanged?: boolean;
    /**
     * What actually happened to the card, taken from the recorded outcome for this customer:
     *
     *  - `NONE` — they hold no card, so the email says nothing about one.
     *  - `UPDATED` — the issuer confirmed the card carries the new name.
     *  - `REPLACEMENT_REQUIRED` — the name cannot be changed on the card they hold, and a replacement
     *    is needed. Said plainly, because the alternative is a customer looking at the old name on their
     *    card wondering whether the change worked.
     */
    card?: "NONE" | "UPDATED" | "REPLACEMENT_REQUIRED";
  } = {},
): string {
  const line = (text: string) =>
    `<p style="margin:0 0 8px;font-size:13px;color:#667085;line-height:1.6;">${text}</p>`;

  const cardLine =
    opts.card === "UPDATED"
      ? line("Your card carries the new name as well.")
      : opts.card === "REPLACEMENT_REQUIRED"
        ? line(
            "One thing to know about your card: the name on a card is set when the card is made, so it " +
              "cannot be changed on the one you have now. You will need a replacement card to show your " +
              "new name — you can order one from the Cards tab, and your current card keeps working " +
              "until you do.",
          )
        : "";

  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};text-align:center;">Your request has been processed</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${firstName}, we have reviewed your request and applied it. Nothing else is needed from you.
    </p>
    <div style="background:#ECFDF3;border:1px solid #ABEFC6;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#067647;">What changed</p>
      <p style="margin:0;font-size:14px;color:#067647;line-height:1.7;">${summary}</p>
    </div>
    ${
      opts.nameChanged
        ? line(
            "Your profile, your account details and anyone who has you saved as a beneficiary now show " +
              "the new name. Receipts and statements issued before today keep the name they were issued " +
              "with, which is normal — they are a record of that date.",
          ) + cardLine
        : ""
    }
    <p style="margin:0;font-size:13px;color:#667085;line-height:1.6;">If you did not request this, contact support immediately.
    </p>
  </td></tr>`);
}

export function profileChangeRejectedEmailHtml(
  firstName: string,
  summary: string,
  reason: string,
): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">We could not make that change</h1>
    <p style="margin:0 0 16px;font-size:15px;color:#667085;line-height:1.6;">Hi ${firstName}, we reviewed your request to change the following and were not able to approve it:
    </p>
    <div style="background:#f9fafb;border:1px solid #E4E7EC;border-radius:12px;padding:16px 20px;margin-bottom:16px;">
      <p style="margin:0;font-size:14px;color:#344054;line-height:1.7;">${summary}</p>
    </div>
    <div style="background:#FFFAEB;border:1px solid #FEDF89;border-radius:12px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#93370D;">Why</p>
      <p style="margin:0;font-size:14px;color:#93370D;line-height:1.7;">${reason}</p>
    </div>
    <p style="margin:0;font-size:13px;color:#667085;line-height:1.6;">Nothing on your account has changed. You can submit a new request once you have what is
      needed, or talk to support.
    </p>
  </td></tr>`);
}

export function kycRejectedEmailHtml(firstName: string, reason: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Document Review — Additional Action Required</h1>
    <p style="margin:0 0 16px;font-size:15px;color:#667085;line-height:1.6;">Hi ${firstName}, unfortunately we were unable to approve your Tier 3 document submission. Here's the feedback from our compliance team:
    </p>
    <div style="background:#FEF3F2;border:1px solid #FECDCA;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#B42318;line-height:1.6;">
        <strong>Reason:</strong>${reason}
      </p>
    </div>
    <p style="margin:0 0 24px;font-size:14px;color:#667085;line-height:1.6;">You can re-submit your documents with the corrected information from the <strong>Settings → KYC Verification</strong> page.
    </p>
  </td></tr>`);
}

export function depositReceivedEmailHtml(opts: {
  firstName: string;
  amount: number;
  bankName: string;
  accountNumber: string;
  reference: string;
  newBalance: number;
}): string {
  const { amount, bankName, accountNumber, reference } = opts;
  const when = formatDate();
  return receiptEmail({
    number: reference,
    facts: [["Amount received", formatNaira(amount)], ["Date received", when], ["Method", "Bank transfer"]],
    lines: [[`Deposit from ${bankName}`, formatNaira(amount)]],
    total: ["Amount credited", formatNaira(amount)],
    details: `<table width="100%" cellpadding="0" cellspacing="0">${detailRow("Source bank", escapeHtml(bankName))}
      ${detailRow("Account number", escapeHtml(maskAccountNumber(accountNumber) ?? accountNumber), true)}
      ${detailRow("Status", "Credited")}
      ${detailRow("Reference", escapeHtml(reference), true)}
    </table>`,
    note: "If you did not expect this deposit, please contact support.",
    preheader: `${formatNaira(amount)} added to your PulsePay wallet`,
  });
}

export function cardFundedEmailHtml(opts: {
  firstName: string;
  amount: number;
  currency: string | null;
  cardLast4: string;
  newCardBalance: number;
  reference?: string | null;
  transactionId?: number | string | null;
}): string {
  const { amount, currency, cardLast4, newCardBalance } = opts;
  const when = formatDate();
  return receiptEmail({
    number: opts.reference || opts.transactionId ? customerReference({ reference: opts.reference, transactionId: opts.transactionId }) : null,
    facts: [["Amount loaded", formatMoney(amount, currency)], ["Date", when], ["Card", `•••• ${cardLast4}`]],
    lines: [[`Top up of card •••• ${cardLast4}`, formatMoney(amount, currency)]],
    total: ["Amount loaded", formatMoney(amount, currency)],
    details: `<table width="100%" cellpadding="0" cellspacing="0">${detailRow("Status", "Funded")}
      ${detailRow("Card balance", formatMoney(newCardBalance, currency))}
    </table>`,
    preheader: `${formatMoney(amount, currency)} loaded onto card •••• ${cardLast4}`,
  });
}

export function cardSpendEmailHtml(opts: {
  firstName: string;
  amount: number;
  currency: string | null;
  merchant: string;
  cardLast4: string;
  reference: string;
}): string {
  const { amount, currency, merchant, cardLast4, reference } = opts;
  const when = formatDate();
  return receiptEmail({
    number: reference,
    facts: [["Amount charged", formatMoney(amount, currency)], ["Date", when], ["Card", `•••• ${cardLast4}`]],
    lines: [[merchant, formatMoney(amount, currency)]],
    total: ["Amount charged", formatMoney(amount, currency)],
    details: `<table width="100%" cellpadding="0" cellspacing="0">${detailRow("Merchant", escapeHtml(merchant))}
      ${detailRow("Status", "Approved")}
      ${detailRow("Reference", escapeHtml(reference), true)}
    </table>`,
    note: "Not you? Freeze the card in the app and contact support.",
    preheader: `${formatMoney(amount, currency)} at ${escapeHtml(merchant)}`,
  });
}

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
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your virtual card is ready</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">Your ${currency} card has been created and is active. You can use it for online payments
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
    <p style="margin:20px 0 0;font-size:12px;color:#98A2B3;line-height:1.6;text-align:center;">Your full card number, expiry and CVV are shown in the app only, behind your transaction PIN.
      We never send them by email.
    </p>
  </td></tr>`,
    `Your ${currency} card ending ${cardLast4} is active and ready to use.`,
  );
}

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
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">We couldn't create your card — you've been refunded</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">Your virtual card could not be created, so we have returned the full amount to your
      PulsePay wallet. You have not been charged anything.
    </p>${amountBadge("Refunded to Your Wallet", formatNaira(refundedNgn), "#067647", "linear-gradient(135deg,#067647 0%,#067647 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Wallet Balance", formatNaira(newBalance))}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Refunded in full")}
    </table>${
      reason
        ? `<div style="background:#FEF3F2;border:1px solid #FECDCA;border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:14px;color:#B42318;line-height:1.6;"><strong>What went wrong:</strong>${escapeHtml(reason)}</p>
    </div>`
        : ""
    }
    <p style="margin:24px 0 0;font-size:14px;color:#667085;line-height:1.6;">You are welcome to try again from the Cards tab. If it fails a second time, reply to this
      email and we will look into it for you.
    </p>
  </td></tr>`,
    `${formatNaira(refundedNgn)} has been returned to your wallet in full.`,
  );
}

export function cardFrozenEmailHtml(opts: {
  firstName: string;
  cardLast4: string;
  cardBalanceUsd?: number;
}): string {
  const { firstName, cardLast4, cardBalanceUsd } = opts;
  return emailWrapper(
    `
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <div style="display:inline-block;background:#FFFAEB;border:1px solid #FEDF89;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#93370D;text-transform:uppercase;letter-spacing:0.05em;">Card Paused</span>
    </div>
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">We've paused your card to stop further fees</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">A payment on your card ending <strong>${cardLast4}</strong> was declined because the card
      balance was too low. Each declined attempt carries a fee, and a merchant will usually keep
      retrying — so we paused the card to stop that happening again.
    </p>
    <div style="background:#ECFDF3;border:1px solid #ABEFC6;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:14px;color:#067647;line-height:1.6;">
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
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your card is active again</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">${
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
    <div style="display:inline-block;background:#FEF3F2;border:1px solid #FECDCA;border-radius:8px;padding:6px 14px;margin-bottom:20px;">
      <span style="font-size:12px;font-weight:700;color:#B42318;text-transform:uppercase;letter-spacing:0.05em;">Payment Declined</span>
    </div>
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${firstName},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">A payment on your card was declined</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">${merchant ? `<strong>${escapeHtml(merchant)}</strong> tried to charge` : "A payment was attempted on"}
      your card ending <strong>${cardLast4}</strong> and it was declined because the card balance
      was too low. The card network charges a fee for a declined attempt, which has been
      ${charged ? "taken from your wallet" : "added to your account"}.
    </p>${amountBadge(charged ? "Decline Fee Charged" : "Decline Fee Owed", formatNaira(feeNgn), "#B42318", "linear-gradient(135deg,#B42318 0%,#B42318 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0">${merchant ? detailRow("Merchant", escapeHtml(merchant)) : ""}
      ${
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
        : `<div style="background:#FFFAEB;border:1px solid #FEDF89;border-radius:10px;padding:16px 20px;margin-top:24px;">
      <p style="margin:0;font-size:14px;color:#93370D;line-height:1.6;">Your wallet balance could not cover this fee, so it is recorded as outstanding. It will be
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
    <div style="font-size:15px;color:#344054;line-height:1.7;">${bodyHtml}
    </div>
  </td></tr>`,
    preheader ?? stripTags(bodyHtml).slice(0, 140),
  );
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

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

export function broadcastEmailHtml(opts: {
  heading: string;
  bodyText: string;
  unsubscribeAddress: string;
  unsubscribeUrl?: string | null;
  preheader?: string;
}): string {
  const { heading, bodyText, unsubscribeAddress, unsubscribeUrl, preheader } = opts;
  const bodyHtml = broadcastBodyToHtml(bodyText);

  return emailWrapper(
    `
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <h1 style="margin:0 0 20px;font-size:22px;font-weight:700;color:${BRAND.ink};line-height:1.35;">${heading}</h1>
    <div style="font-size:15px;color:#344054;line-height:1.7;">
      ${bodyHtml}
    </div>
  </td></tr>`,
    preheader ?? stripTags(bodyHtml).slice(0, 140),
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
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#B42318;text-align:center;">LOW PROVIDER FLOAT — ACTION REQUIRED</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${adminName}, the corporate card provider float balance has dropped below your alert threshold.
    </p>
    <div style="background:#FEF3F2;border:2px solid #FECDCA;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Current Balance", `$${currentBalance.toFixed(2)}`)}
        ${detailRow("Alert Threshold", `$${threshold.toFixed(2)}`)}
        ${detailRow("Shortfall", `$${(threshold - currentBalance).toFixed(2)}`)}
        ${detailRow("Time Detected", formatDate())}
      </table>
    </div>
    <p style="margin:0 0 24px;font-size:14px;color:#B42318;font-weight:600;text-align:center;">Top up the provider float immediately to prevent user card transactions from failing!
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
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#93370D;text-align:center;">Ledger Discrepancy Detected</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;text-align:center;">Hi ${adminName}, the nightly reconciliation engine for <strong>${date}</strong> has detected mismatches between gateway settlements and wallet records.
    </p>
    <div style="background:#FFFAEB;border:2px solid #FEDF89;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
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
    <p style="margin:0 0 24px;color:#667085;font-size:15px;">Hi ${firstName}, we noticed a new sign-in to your PulsePay account.</p>
    <div style="background:#FFFAEB;border:2px solid #FEDF89;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Time", time)}
        ${detailRow("Device", userAgent.slice(0, 80))}
        ${detailRow("IP Address", ip)}
      </table>
    </div>
    <p style="margin:0 0 16px;color:#667085;font-size:14px;line-height:1.6;">If this was you, no action is needed. If you don't recognise this activity, please change your password immediately and contact support.</p>
  </td></tr>`);
}

export function passwordChangedEmailHtml(firstName: string, time: string, method: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Password updated", "positive")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Password Changed Successfully</h1>
    <p style="margin:0 0 24px;color:#667085;font-size:15px;">Hi ${firstName}, your PulsePay password was successfully changed.</p>
    <div style="background:#ECFDF3;border:2px solid #ABEFC6;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Changed At", time)}
        ${detailRow("Method", method)}
      </table>
    </div>
    <p style="margin:0 0 16px;color:#667085;font-size:14px;line-height:1.6;">If you did not make this change, please contact our support team immediately to secure your account. We recommend enabling two-factor authentication for added security.</p>
  </td></tr>`);
}

export function accountLockedEmailHtml(firstName: string, reason: string, until: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Account locked", "critical")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:#B42318;">Account Temporarily Locked</h1>
    <p style="margin:0 0 24px;color:#667085;font-size:15px;">Hi ${firstName}, your PulsePay account has been temporarily locked for your security.</p>
    <div style="background:#FEF3F2;border:2px solid #FECDCA;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Reason", reason)}
        ${detailRow("Locked Until", until)}
      </table>
    </div>
    <p style="margin:0 0 16px;color:#667085;font-size:14px;line-height:1.6;">If you believe this is an error or need immediate assistance, please contact our support team. Your account will be automatically unlocked after the specified duration.</p>
  </td></tr>`);
}

export function debitAlertEmailHtml(opts: { firstName: string; amount: number; description: string; newBalance: number; time?: string }): string {
  const { firstName, amount, description, newBalance, time } = opts;
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Debit alert", "neutral")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Money left your wallet</h1>
    <p style="margin:0 0 24px;color:#667085;font-size:15px;">Hi ${firstName}, a debit has been made on your PulsePay wallet.</p>${amountBadge("Amount Debited", formatNaira(amount), "#B42318", "linear-gradient(135deg,#B42318 0%,#B42318 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", time || formatDate())}
    </table>
    <div style="background:#FFFAEB;border:1px solid #FEDF89;border-radius:8px;padding:14px 18px;margin-bottom:16px;">
      <p style="margin:0;font-size:13px;color:#93370D;line-height:1.5;">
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
    <p style="margin:0 0 24px;color:#667085;font-size:15px;">Hi ${firstName}, your PulsePay wallet has been credited.</p>${amountBadge("Amount Credited", formatNaira(amount), "#067647", "linear-gradient(135deg,#067647 0%,#067647 100%)")}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", time || formatDate())}
    </table>
    <div style="background:#ECFDF3;border:1px solid #ABEFC6;border-radius:8px;padding:14px 18px;margin-bottom:16px;">
      <p style="margin:0;font-size:13px;color:#067647;line-height:1.5;">
        <strong>Not expecting this credit?</strong>If you are unsure about this transaction, please contact our support team for clarification.
      </p>
    </div>
  </td></tr>`);
}

export function largeTxAlertEmailHtml(opts: { firstName: string; amount: number; type: "debit" | "credit"; description: string; newBalance: number }): string {
  const { firstName, amount, type, description, newBalance } = opts;
  const solid = type === "debit" ? "#B42318" : "#067647";
  const gradient =
    type === "debit"
      ? "linear-gradient(135deg,#B42318 0%,#B42318 100%)"
      : "linear-gradient(135deg,#067647 0%,#067647 100%)";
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
    <p style="margin:0 0 24px;color:#667085;font-size:15px;">Hi ${firstName}, a large transaction occurred on your account. Please verify this was authorised by you.</p>${amountBadge(label, formatNaira(amount), solid, gradient)}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${detailRow("Description", description)}
      ${detailRow("New Balance", formatNaira(newBalance))}
      ${detailRow("Time", formatDate())}
    </table>
    <div style="background:#FEF3F2;border:1px solid #FECDCA;border-radius:8px;padding:14px 18px;margin-bottom:20px;">
      <p style="margin:0;font-size:13px;color:#B42318;line-height:1.5;">
        <strong>Important:</strong> If you did not authorise this transaction, freeze your account in the app now and email support@pulsepay.com.ng.
      </p>
    </div>
  </td></tr>`);
}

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

  function formatTxType(type: string): string {
    return type
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function isCredit(t: typeof txns[number]): boolean {
    if (t.type === "topup" || t.type === "credit" || t.type === "deposit") return true;
    if (t.type === "transfer_in") return true;
    if (t.toWalletId === walletId && t.fromWalletId !== walletId) return true;
    return false;
  }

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

  const rows = txns.map((t, i) => {
    const incoming = isCredit(t);
    const amt = parseFloat(String(t.amount));
    const sign = incoming ? "+" : "-";
    const amountColor = incoming ? "#067647" : "#B42318";
    const dateStr = t.createdAt ? new Date(t.createdAt as string).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" }) : "";
    const statusLabel = (t.status || "completed").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    return `<tr style="border-bottom:1px solid ${BRAND.line};">
      <td style="padding:12px 8px;font-size:12px;color:#667085;text-align:center;">${i + 1}</td>
      <td style="padding:12px 8px;font-size:12px;color:#344054;">${dateStr}</td>
      <td style="padding:12px 8px;font-size:12px;color:#344054;font-weight:500;">${formatTxType(t.type)}</td>
      <td style="padding:12px 8px;font-size:12px;color:#667085;">${t.note || "-"}</td>
      <td style="padding:12px 8px;font-size:13px;color:${amountColor};font-weight:700;text-align:right;">${sign}${formatNaira(amt)}</td>
      <td style="padding:12px 8px;font-size:11px;text-align:center;">
        <span style="display:inline-block;padding:2px 8px;border-radius:12px;background:${statusLabel.toLowerCase() === "completed" || statusLabel.toLowerCase() === "success" ? "#ECFDF3" : "#FFFAEB"};color:${statusLabel.toLowerCase() === "completed" || statusLabel.toLowerCase() === "success" ? "#067647" : "#93370D"};font-weight:600;font-size:10px;text-transform:uppercase;">${statusLabel}</span>
      </td>
    </tr>`;
  }).join("");

  const emptyState = `<tr><td colspan="6" style="padding:40px 8px;text-align:center;color:#98A2B3;font-size:14px;">No transactions found for this period.</td></tr>`;

  const content = `
  <tr><td class="pp-gutter" style="padding:40px 40px 24px;">
    ${pillRow("Account statement", "neutral")}
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Statement for ${monthName} ${year}</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#667085;line-height:1.6;">Hi ${firstName}, here is your account statement for the requested period.
    </p>

    <!-- Account details -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;background:#F2F4F7;border-radius:10px;padding:4px;">
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#667085;">Account Holder</td>
        <td style="padding:12px 16px;font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;">${firstName}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#667085;border-top:1px solid #E4E7EC;">Email</td>
        <td style="padding:12px 16px;font-size:13px;color:${BRAND.ink};text-align:right;border-top:1px solid #E4E7EC;">${accountEmail}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#667085;border-top:1px solid #E4E7EC;">Period</td>
        <td style="padding:12px 16px;font-size:13px;font-weight:600;color:${BRAND.ink};text-align:right;border-top:1px solid #E4E7EC;">${monthName} ${year}</td>
      </tr>
      <tr>
        <td style="padding:12px 16px;font-size:13px;color:#667085;border-top:1px solid #E4E7EC;">Generated</td>
        <td style="padding:12px 16px;font-size:13px;color:${BRAND.ink};text-align:right;border-top:1px solid #E4E7EC;">${formatDate()}</td>
      </tr>
    </table>

    <!-- Summary badges -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        <td width="33%" style="padding:0 4px 0 0;">
          <div style="background:#ECFDF3;border:1px solid #ABEFC6;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#067647;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Total Credits</div>
            <div style="font-size:16px;font-weight:800;color:#067647;">${formatNaira(totalCredits)}</div>
          </div>
        </td>
        <td width="33%" style="padding:0 4px;">
          <div style="background:#FEF3F2;border:1px solid #FECDCA;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#B42318;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Total Debits</div>
            <div style="font-size:16px;font-weight:800;color:#B42318;">${formatNaira(totalDebits)}</div>
          </div>
        </td>
        <td width="33%" style="padding:0 0 0 4px;">
          <div style="background:#F2F4F7;border:1px solid #E4E7EC;border-radius:10px;padding:16px;text-align:center;">
            <div style="font-size:11px;color:#101828;font-weight:600;text-transform:uppercase;margin-bottom:4px;">Net Change</div>
            <div style="font-size:16px;font-weight:800;color:${netChange >= 0 ? "#067647" : "#B42318"};">${netChange >= 0 ? "+" : "-"}${formatNaira(Math.abs(netChange))}</div>
          </div>
        </td>
      </tr>
    </table>

    <!-- Transactions table -->
    <div style="border:1px solid #E4E7EC;border-radius:12px;overflow:hidden;">
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
        <thead>
          <tr style="background:#F2F4F7;">
            <th style="padding:12px 8px;text-align:center;font-size:11px;color:#667085;font-weight:600;border-bottom:1px solid #E4E7EC;">#</th>
            <th style="padding:12px 8px;text-align:left;font-size:11px;color:#667085;font-weight:600;border-bottom:1px solid #E4E7EC;">Date</th>
            <th style="padding:12px 8px;text-align:left;font-size:11px;color:#667085;font-weight:600;border-bottom:1px solid #E4E7EC;">Type</th>
            <th style="padding:12px 8px;text-align:left;font-size:11px;color:#667085;font-weight:600;border-bottom:1px solid #E4E7EC;">Description</th>
            <th style="padding:12px 8px;text-align:right;font-size:11px;color:#667085;font-weight:600;border-bottom:1px solid #E4E7EC;">Amount</th>
            <th style="padding:12px 8px;text-align:center;font-size:11px;color:#667085;font-weight:600;border-bottom:1px solid #E4E7EC;">Status</th>
          </tr>
        </thead>
        <tbody>${txns.length === 0 ? emptyState : rows}
        </tbody>
      </table>
    </div>

    <!-- Transaction count -->
    <p style="margin:16px 0 0;font-size:12px;color:#98A2B3;text-align:right;">Total transactions: <strong>${txns.length}</strong>
    </p>
  </td></tr>`;

  return emailWrapper(content);
}

export function accountClosureRequestedEmailHtml(firstName: string, effectiveDate: string): string {
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px;">
    ${pillRow("Closure scheduled", "caution")}
    <h1 class="pp-h1" style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your account is scheduled to close</h1>
    <p style="margin:0 0 20px;color:#667085;font-size:15px;">Hi ${firstName}, we received a request to close your PulsePay account.
      It will remain open until <strong style="color:${BRAND.ink};">${effectiveDate}</strong>.
    </p>
    <div style="background:#FEF3F2;border:2px solid #FECDCA;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#B42318;">Didn't ask for this?</p>
      <p style="margin:0;color:#B42318;font-size:14px;line-height:1.6;">Sign in and choose <strong>Keep my account</strong> to cancel immediately, then
        change your password. If you cannot sign in, contact support straight away.
      </p>
    </div>
    <p style="margin:0 0 8px;color:#667085;font-size:14px;line-height:1.6;">After that date you will no longer be able to sign in, and we will erase your
      contact details and profile.
    </p>
    <p style="margin:0;color:#667085;font-size:14px;line-height:1.6;">We are required to keep records of your past transactions and identity checks
      for a period set by financial regulation, even after your account closes.
      Those records are kept secure, are not used to contact you, and are erased
      once that period expires.
    </p>
  </td></tr>
  `);
}

export function vaultWithdrawalScheduledEmailHtml(opts: {
  firstName: string;
  vaultName: string;
  gross: number;
  penalty: number;
  net: number;
  holdMinutes: number;
  arrivesAt: string;
}): string {
  const { firstName, vaultName, gross, penalty, net, holdMinutes, arrivesAt } = opts;
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Vault withdrawal on its way</h1>
    <p style="margin:0 0 4px;font-size:15px;color:#667085;line-height:1.6;">We've started a withdrawal from your <strong style="color:${BRAND.ink};">${escapeHtml(vaultName)}</strong> vault.
      It will reach your wallet in about <strong style="color:${BRAND.ink};">${holdMinutes} minutes</strong> — around ${escapeHtml(arrivesAt)}.
    </p>${amountBadge("Arriving in your wallet", formatNaira(net), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount taken from vault", formatNaira(gross))}
      ${penalty > 0 ? detailRow("Early-break penalty", `− ${formatNaira(penalty)}`) : ""}
      ${detailRow("You'll receive", formatNaira(net))}
      ${detailRow("Requested", formatDate())}
      ${detailRow("Expected arrival", escapeHtml(arrivesAt))}
    </table>
    <div style="background:#FEF3F2;border:2px solid #FECDCA;border-radius:12px;padding:20px 24px;margin:24px 0 0;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#B42318;">Didn't do this? You can still stop it.</p>
      <p style="margin:0;color:#B42318;font-size:14px;line-height:1.6;">The money has left the vault but has <strong>not</strong> been paid out yet. Open PulsePay,
        go to <strong>Vault</strong> and tap <strong>Cancel withdrawal</strong> — the full
        ${formatNaira(gross)} goes straight back into your vault and no penalty is charged.
        After ${escapeHtml(arrivesAt)} the payment completes and cannot be undone.
      </p>
      <p style="margin:12px 0 0;color:#B42318;font-size:14px;line-height:1.6;">If you cannot sign in, contact support immediately and change your password.
      </p>
    </div>
  </td></tr>`);
}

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
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 24px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your vault money has arrived</h1>${amountBadge("Credited to your wallet", formatNaira(net), "#067647")}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount from vault", formatNaira(gross))}
      ${penalty > 0 ? detailRow("Early-break penalty", `− ${formatNaira(penalty)}`) : ""}
      ${detailRow("Date & Time", formatDate())}
      ${detailRow("Status", "Completed")}
      ${detailRow("Wallet Balance", formatNaira(newBalance))}
    </table>${penalty > 0 ? `<p style="margin:20px 0 0;font-size:13px;color:#667085;line-height:1.6;">Your statement shows this as two lines — the full ${formatNaira(gross)} coming back from your
      vault, and the ${formatNaira(penalty)} early-break penalty — so the figures add up.
    </p>` : ""}
    <p style="margin:24px 0 0;font-size:13px;color:#98A2B3;line-height:1.6;">If you did not authorise this withdrawal, please contact support immediately.
    </p>
  </td></tr>`);
}

export function vaultWithdrawalCancelledEmailHtml(opts: {
  firstName: string;
  vaultName: string;
  gross: number;
  bySupport?: boolean;
}): string {
  const { firstName, vaultName, gross, bySupport } = opts;
  return emailWrapper(`
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    <p style="margin:0 0 4px;font-size:15px;color:#667085;">Hi ${escapeHtml(firstName) || "there"},</p>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Vault withdrawal cancelled</h1>
    <p style="margin:0 0 4px;font-size:15px;color:#667085;line-height:1.6;">${bySupport
        ? "Our support team stopped this withdrawal before it was paid out."
        : "You stopped this withdrawal before it was paid out."}
      Nothing left your vault and no penalty was charged.
    </p>${amountBadge("Back in your vault", formatNaira(gross), BRAND.coral)}
    <table width="100%" cellpadding="0" cellspacing="0">${detailRow("Vault", escapeHtml(vaultName))}
      ${detailRow("Amount restored", formatNaira(gross))}
      ${detailRow("Cancelled", formatDate())}
      ${detailRow("Penalty charged", "None")}
    </table>${bySupport ? `<div style="background:#FEF3F2;border:2px solid #FECDCA;border-radius:12px;padding:20px 24px;margin:24px 0 0;">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#B42318;">Why did support stop it?</p>
      <p style="margin:0;color:#B42318;font-size:14px;line-height:1.6;">Usually because the withdrawal looked like it might not have come from you. If you
        <strong>did</strong> mean to withdraw, sign in and try again. If you did not, change your
        password now and contact us.
      </p>
    </div>` : ""}
  </td></tr>`);
}

const escapeHtml = escapeHtmlShared;

export function statementDeliveryEmailHtml(opts: {
  customerName: string;
  periodLabel: string;
  accountNumber: string | null;
}): string {
  return emailWrapper(
    `
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    ${statusPill("Statement of account", "debit")}
    <h1 class="pp-h1" style="margin:16px 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your statement is attached</h1>
    <p style="margin:0 0 20px;color:#344054;font-size:14px;line-height:1.6">Hi ${escapeHtml(opts.customerName)}, your statement of account for <strong>${escapeHtml(opts.periodLabel)}</strong> is attached
      as a PDF.${opts.accountNumber ? ` It covers account ${escapeHtml(opts.accountNumber)}.` : ""}
    </p>
    <p style="margin:0 0 20px;color:#344054;font-size:14px;line-height:1.6">It lists every transaction for the period, your opening and closing balances,
      and a verification code anyone you give it to can check against our records.
    </p>
    <p style="margin:0 0 16px;color:#667085;font-size:12px;line-height:1.6">You requested this statement in the PulsePay app, and we sent it only to the
      email address registered on your account. If anything on it looks wrong,
      contact us through Support in the app.
    </p>
    <p style="margin:0;color:#667085;font-size:11px;line-height:1.6">PulsePay NG &middot; RC: 9753253</p>
  </td></tr>`,
    `Your PulsePay statement for ${opts.periodLabel} is attached`,
  );
}

/** Covering email for a card statement. Same frame as the account statement; card wording. */
export function cardStatementDeliveryEmailHtml(opts: {
  customerName: string;
  periodLabel: string;
  cardLabel: string;
}): string {
  return emailWrapper(
    `
  <tr><td class="pp-gutter" style="padding:40px 40px 32px;">
    ${statusPill("Card statement", "debit")}
    <h1 class="pp-h1" style="margin:16px 0 8px;font-size:22px;font-weight:700;color:${BRAND.ink};">Your card statement is attached</h1>
    <p style="margin:0 0 20px;color:#344054;font-size:14px;line-height:1.6">Hi ${escapeHtml(opts.customerName)}, the statement for your card
      <strong>${escapeHtml(opts.cardLabel)}</strong> for <strong>${escapeHtml(opts.periodLabel)}</strong> is attached as a PDF.
    </p>
    <p style="margin:0 0 20px;color:#344054;font-size:14px;line-height:1.6">It lists every card transaction for the period, in the card's
      currency, and a verification code anyone you give it to can check against our records.
    </p>
    <p style="margin:0 0 16px;color:#667085;font-size:12px;line-height:1.6">You requested this statement in the PulsePay app, and we sent it only to the
      email address registered on your account. If anything on it looks wrong,
      contact us through Support in the app.
    </p>
    <p style="margin:0;color:#667085;font-size:11px;line-height:1.6">PulsePay NG &middot; RC: 9753253</p>
  </td></tr>`,
    `Your PulsePay card statement for ${opts.periodLabel} is attached`,
  );
}

/** Staff console sign-in code. Staff mail uses the same frame as customer mail. */
export function adminOtpEmailHtml(code: string): string {
  return shell(
    section(
      headline("Your admin sign-in code") +
        lede("Enter this code to finish signing in to the PulsePay admin console.") +
        codePanel("Expires in 5 minutes", code) +
        securityNotice("Do not share this code. If you did not try to sign in, tell your administrator now."),
    ),
    { preheader: "Your PulsePay admin sign-in code", label: "Staff console" },
  );
}

export function staffInviteEmailHtml(opts: {
  fullName: string;
  roles: string[];
  department: string;
  inviteLink: string;
}): string {
  const inviteLink = opts.inviteLink;
  return shell(
    section(
      headline("You have been invited to the PulsePay staff console") +
        lede(`${opts.fullName}, an administrator has invited you to join the PulsePay staff console.`) +
        `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:0 0 24px;">${
          infoRow("Role", opts.roles.join(", ")) + infoRow("Department", opts.department)
        }</table>` +
        ctaButton(inviteLink, "Accept invitation") +
        closingNote("This invitation expires in 48 hours. If you were not expecting it, you can ignore this email."),
    ),
    { preheader: "Accept your PulsePay staff console invitation", label: "Staff console" },
  );
}

export function securityAlertEmailHtml(opts: {
  type: string;
  severity: string;
  ipAddress?: string | null;
  endpoint?: string | null;
  userId?: string | null;
  details?: string | null;
  suppressedSincePrevious: number;
  coalesceMinutes: number;
}): string {
  const critical = opts.severity === "critical";
  return internalAlert({
    tone: critical ? "critical" : "caution",
    title: `Security event: ${opts.type}`,
    summary: opts.details ?? "No details were recorded.",
    rows: [
      ["Severity", opts.severity.toUpperCase()],
      ["IP address", opts.ipAddress ?? "unknown"],
      ["Endpoint", opts.endpoint ?? "N/A"],
      ["User ID", opts.userId ?? "N/A"],
      ["Time", new Date().toISOString()],
    ],
    footnote:
      (opts.suppressedSincePrevious > 0
        ? `${opts.suppressedSincePrevious} further occurrence(s) in the last ${opts.coalesceMinutes} minutes were recorded and not emailed separately. `
        : "") +
      `The full event log is in the admin console, Security tab. Repeats of the same event for the same account are grouped for ${opts.coalesceMinutes} minutes; every one is still recorded.`,
  });
}

export function serviceStatusEmailHtml(opts: { down: boolean; error?: string }): string {
  return internalAlert({
    tone: opts.down ? "critical" : "positive",
    title: opts.down ? "PulsePay cannot reach its database" : "PulsePay database is responding again",
    summary: opts.down
      ? "The database health check failed 3 times in a row. Check the pulsepay-prod-api service in ECS and its logs in /pulsepay/prod/api."
      : "The database health check is passing again.",
    rows: [["Time", new Date().toISOString()], ...(opts.error ? ([["Error", opts.error]] as Array<[string, string]>) : [])],
  });
}
