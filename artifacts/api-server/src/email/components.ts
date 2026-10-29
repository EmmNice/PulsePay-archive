import {
  BRAND_HEADER,
  EMAIL_BRAND,
  FONT,
  LAYOUT,
  RADIUS,
  SPACE,
  SURFACE,
  TEXT,
  TONE,
  TYPE,
  type ToneName,
} from "./theme.js";

/**
 * Building blocks for every PulsePay email.
 *
 * Constraints these follow, because mail clients are not browsers:
 * - Layout is tables only. Gmail strips flexbox and Outlook for Windows renders with Word.
 * - Every filled surface sets `bgcolor` as well as `background`, for clients that drop styles.
 * - One image only: the masthead from our own domain (BRAND_HEADER), with alt text and a fixed
 *   size so a client that blocks images still lays out the same. No web fonts.
 * - The only accent is coral. Status colour (green/amber/red) is used only on pills and notices.
 */

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function responsiveStyles(): string {
  return `<style>
    :root { color-scheme: light; supported-color-schemes: light; }
    /* Outlook.com resets these on the body it wraps around the message. */
    body, table, td, p, a, span { -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
    table { border-collapse:collapse; }
    img { border:0; outline:none; text-decoration:none; -ms-interpolation-mode:bicubic; }
    a { color:${EMAIL_BRAND.coralInk}; }
    @media only screen and (max-width:620px) {
      .pp-page      { padding:${LAYOUT.PAGE_PAD_SM} 0 !important; }
      .pp-card      { border-radius:0 !important; border-left:0 !important; border-right:0 !important; }
      .pp-gutter    { padding-left:${LAYOUT.GUTTER_SM} !important; padding-right:${LAYOUT.GUTTER_SM} !important; }
      .pp-display   { font-size:28px !important; }
      .pp-h1        { font-size:20px !important; }
      .pp-btn a     { display:block !important; }
      .pp-code      { font-size:30px !important; letter-spacing:6px !important; padding:18px 16px !important; }
      .pp-hide-sm   { display:none !important; }
      /* The three receipt facts stay side by side, as on a paper receipt, just smaller. */
      .pp-fact div  { font-size:12.5px !important; }
      /* Label and value stay on one line; the value wraps inside its own column. */
      .pp-rowlabel  { width:42% !important; padding-right:12px !important; }
      .pp-rowvalue  { width:58% !important; word-break:break-word !important; }
    }
  </style>`;
}

function preheaderBlock(text: string): string {
  if (!text) return "";
  const filler = "&#8204;&nbsp;".repeat(60);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${escapeHtml(text)}${filler}</div>`;
}

/**
 * The masthead: one image, the coral diagonal band with the PulsePay mark on a round badge, the
 * width of the card. An optional label sits under it, centred.
 */
function lockup(label?: string): string {
  const caption = label
    ? `<tr><td align="center" style="padding:0 ${LAYOUT.GUTTER} ${SPACE.md};font-family:${FONT.sans};font-size:${TYPE.eyebrow.size};font-weight:600;letter-spacing:${TYPE.eyebrow.tracking};text-transform:uppercase;color:${TEXT.onBrand};">${escapeHtml(label)}</td></tr>`
    : "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td align="center" style="padding:${SPACE.xl} ${SPACE.lg} ${SPACE.lg};font-size:0;line-height:0;">
            <img src="${BRAND_HEADER.src}" width="${BRAND_HEADER.width}" height="${BRAND_HEADER.height}" alt="${BRAND_HEADER.alt}" style="display:block;width:100%;max-width:${BRAND_HEADER.width}px;height:auto;border:0;outline:none;font-family:${FONT.sans};font-size:40px;font-weight:800;line-height:1.2;color:${EMAIL_BRAND.wordmark};">
          </td></tr>${caption}
        </table>`;
}

export const OPERATING_COMPANY = "ENICE Technology Limited";

function copyrightYear(): string {
  return String(new Date().getFullYear());
}

/**
 * Sits under the card, on the page colour: security line, how to reach a person, legal.
 *
 * Deliberately link-free apart from the support mailto (see __tests__/emailLinkPolicy.test.ts):
 * transactional mail that sends customers to a website trains the click that phishing relies on.
 */
function footerBlock(unsubscribeMailto?: string): string {
  const p = (size: keyof typeof TYPE, colour: string, extra = "") =>
    `margin:0 0 ${SPACE.md};padding:0;font-family:${FONT.sans};font-size:${TYPE[size].size};line-height:${TYPE[size].lh};color:${colour};${extra}`;
  const rule = `<div style="height:1px;line-height:1px;font-size:0;background:${EMAIL_BRAND.line};margin:${SPACE.lg} 0;">&nbsp;</div>`;

  const unsub = unsubscribeMailto
    ? `<p style="${p("legal", TEXT.muted)}"><a href="${unsubscribeMailto}" style="color:${TEXT.muted};text-decoration:underline;font-weight:600;">Unsubscribe</a> from announcements. Alerts about your account and your money continue.</p>`
    : "";

  return `<tr>
          <td class="pp-gutter pp-footer" style="padding:0 ${LAYOUT.GUTTER} ${SPACE.xl};">
            <p style="${p("body", TEXT.body)}">Thanks,<br>The PulsePay Team</p>${rule}
            <p style="${p("footnote", TEXT.body, "font-weight:600;")}">PulsePay will never request your transaction PIN, password, or OTP.</p>
            <p style="${p("footnote", TEXT.muted)}">Need assistance? Email <a href="mailto:support@pulsepay.com.ng" style="color:${EMAIL_BRAND.coralInk};text-decoration:none;font-weight:600;">support@pulsepay.com.ng</a> or open Help &amp; support in the app.</p>${rule}${unsub}
            <p style="${p("legal", TEXT.muted)}">&copy; ${copyrightYear()} PulsePay, operated by ${OPERATING_COMPANY}. All rights reserved.</p>
            <p style="margin:${SPACE.lg} 0 0;padding:0;font-family:${FONT.sans};font-size:56px;font-weight:800;line-height:1;color:${EMAIL_BRAND.frame};" aria-hidden="true">PulsePay</p>
          </td>
        </tr>`;
}

/**
 * Removes every box from an email's content: fills, borders, rounded corners and the padding that
 * went with them, on divs, spans and tables. What is left reads straight down the page, as in
 * Kuda's emails. Buttons (their cells) and the thin divider lines between rows are kept.
 */
export function flattenBoxes(html: string): string {
  return html.replace(/<(div|span|table)\b([^>]*)>/gi, (whole, tag: string, attrs: string) => {
    if (/class="[^"]*pp-btn/.test(attrs)) return whole;
    const m = attrs.match(/style="([^"]*)"/);
    let next = attrs.replace(/\sbgcolor="[^"]*"/gi, "");
    if (!m) return `<${tag}${next}>`;
    const style = m[1];
    const boxed = /(^|;)\s*(background(-color)?|border(?!-collapse)[a-z-]*)\s*:/i.test(style);
    let cleaned = style
      .replace(/(^|;)\s*background(-color)?\s*:[^;]*/gi, "$1")
      .replace(/(^|;)\s*border(?!-collapse)[a-z-]*\s*:[^;]*/gi, "$1");
    if (boxed) cleaned = cleaned.replace(/(^|;)\s*padding\s*:[^;]*/gi, "$1");
    if (boxed && /display\s*:\s*inline-block/i.test(cleaned)) cleaned = cleaned.replace(/(^|;)\s*display\s*:\s*inline-block/gi, "$1");
    cleaned = cleaned.replace(/;{2,}/g, ";").replace(/^;/, "");
    next = next.replace(m[0], `style="${cleaned}"`);
    return `<${tag}${next}>`;
  });
}

export function shell(
  sections: string,
  opts: { preheader?: string; unsubscribeMailto?: string; label?: string } = {},
): string {
  return `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no">
<title>PulsePay</title>
${responsiveStyles()}
</head>
<body style="margin:0;padding:0;width:100%;background:${SURFACE.page};font-family:${FONT.sans};">${preheaderBlock(opts.preheader ?? "")}
  <table role="presentation" class="pp-page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${SURFACE.page}" style="background:${SURFACE.page};padding:0 0 ${LAYOUT.PAGE_PAD};">
    <tr><td align="center">
      <!--[if mso | IE]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:${LAYOUT.CONTENT_MAX};margin:0 auto;">
        <tr><td class="pp-band">${lockup(opts.label)}</td></tr>
        <tr><td class="pp-frame" style="padding:0 ${SPACE.md};">
          <table role="presentation" class="pp-card" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${SURFACE.card}" style="max-width:${LAYOUT.CONTENT_MAX};margin:0 auto;background:${SURFACE.card};border-radius:${RADIUS.sm};overflow:hidden;">${flattenBoxes(sections)}${footerBlock(opts.unsubscribeMailto)}
          </table>
        </td></tr>
      </table>
      <!--[if mso | IE]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
}

export function section(inner: string): string {
  return `<tr><td class="pp-gutter" style="padding:${SPACE.xl} ${LAYOUT.GUTTER} ${SPACE.xl};">${inner}</td></tr>`;
}

/** Small uppercase label above a headline, e.g. "Transfer receipt". */
export function eyebrow(text: string): string {
  return `<p style="margin:0 0 ${SPACE.sm};${cssOf("eyebrow", EMAIL_BRAND.coralInk)}">${escapeHtml(text)}</p>`;
}

export function greeting(firstName: string): string {
  return `<p style="margin:0 0 ${SPACE.xs};${cssOf("lede", TEXT.muted)}">Hi ${escapeHtml(firstName || "there")},</p>`;
}

export function headline(text: string): string {
  return `<h1 class="pp-h1" style="margin:0 0 ${SPACE.sm};${cssOf("h1", TEXT.heading)}">${escapeHtml(text)}</h1>`;
}

export function lede(text: string): string {
  return `<p style="margin:0 0 ${SPACE.lg};${cssOf("lede", TEXT.body)}">${escapeHtml(text)}</p>`;
}

export function paragraph(text: string, opts: { html?: boolean; muted?: boolean } = {}): string {
  const colour = opts.muted === false ? TEXT.body : TEXT.muted;
  const body = opts.html ? text : escapeHtml(text);
  return `<p style="margin:0 0 ${SPACE.md};${cssOf("body", colour)}">${body}</p>`;
}

function cssOf(step: keyof typeof TYPE, colour: string): string {
  const t = TYPE[step] as { size: string; weight: string; lh: string; tracking?: string };
  return (
    `font-family:${FONT.sans};font-size:${t.size};font-weight:${t.weight};` +
    `line-height:${t.lh};color:${colour};` +
    (t.tracking ? `letter-spacing:${t.tracking};text-transform:uppercase;` : "")
  );
}

/** The figure a receipt is about. Ink on a hairline panel; the amount is the loudest thing. */
export function amountPanel(label: string, amount: string): string {
  return `<div style="margin:${SPACE.lg} 0;">
      <div style="${cssOf("eyebrow", TEXT.muted)}">${escapeHtml(label)}</div>
      <div class="pp-display" style="margin-top:6px;${cssOf("display", TEXT.heading)}">${escapeHtml(amount)}</div>
    </div>`;
}

/**
 * The top of a receipt: "Receipt from PulsePay" and its number, centred under the masthead.
 */
/**
 * The number printed under "Receipt from PulsePay". A ledger reference is a UUID, which is
 * unreadable at that size, so it shows as its first eight characters in two groups (63FE-F2F6).
 * The full reference stays in the Details rows, which is what support searches by.
 */
export function shortReceiptNumber(reference: string): string {
  const hex = reference.replace(/-/g, "");
  if (/^[0-9a-f]{32}$/i.test(hex)) return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`.toUpperCase();
  return reference;
}

export function receiptHeading(title: string, number: string | null): string {
  const sub = number
    ? `Receipt #${escapeHtml(shortReceiptNumber(number))}`
    : "Receipt";
  return `<h1 class="pp-h1" style="margin:0;text-align:center;${cssOf("h1", TEXT.heading)}">${escapeHtml(title)}</h1>
    <p style="margin:${SPACE.xs} 0 ${SPACE.xl};text-align:center;${cssOf("small", TEXT.muted)}">${sub}</p>`;
}

/** Up to three facts side by side: amount, date and payment method. Stacks on a phone. */
export function receiptFacts(facts: Array<[string, string]>): string {
  const width = Math.floor(100 / Math.max(1, facts.length));
  const cells = facts
    .map(
      ([label, value]) => `<td class="pp-fact" width="${width}%" valign="top" style="width:${width}%;padding:0 ${SPACE.sm} ${SPACE.md} 0;">
        <div style="${cssOf("eyebrow", TEXT.muted)}">${escapeHtml(label)}</div>
        <div style="margin-top:6px;${cssOf("body", TEXT.heading)}font-weight:600;">${escapeHtml(value)}</div>
      </td>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${SPACE.md};"><tr>${cells}</tr></table>`;
}

/**
 * The SUMMARY box: what was paid for, line by line, and the total in bold under a rule. The
 * amount the receipt is about is the loudest number in it.
 */
export function receiptSummary(lines: Array<[string, string]>, total: [string, string]): string {
  const row = (label: string, value: string) => `<tr>
        <td style="padding:10px 0;${cssOf("body", TEXT.body)}">${escapeHtml(label)}</td>
        <td align="right" style="padding:10px 0;${cssOf("body", TEXT.heading)}white-space:nowrap;">${escapeHtml(value)}</td>
      </tr>`;
  return `<div style="margin:0 0 ${SPACE.sm};${cssOf("eyebrow", TEXT.muted)}">Summary</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${SPACE.lg};">
    <tr><td style="padding:0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${lines.map(([l, v]) => row(l, v)).join("")}
        <tr>
          <td style="padding:12px 0 10px;border-top:1px solid ${EMAIL_BRAND.line};${cssOf("body", TEXT.heading)}font-weight:700;">${escapeHtml(total[0])}</td>
          <td align="right" class="pp-display-sm" style="padding:12px 0 10px;border-top:1px solid ${EMAIL_BRAND.line};${cssOf("h1", TEXT.heading)}white-space:nowrap;">${escapeHtml(total[1])}</td>
        </tr>
      </table>
    </td></tr>
  </table>`;
}

/** A small uppercase label above a block, e.g. "Details". */
export function blockLabel(text: string): string {
  return `<div style="margin:0 0 ${SPACE.xs};${cssOf("eyebrow", TEXT.muted)}">${escapeHtml(text)}</div>`;
}

/** Closing line of a receipt: where to ask about it. */
export function receiptHelp(): string {
  return `<p style="margin:${SPACE.lg} 0 0;${cssOf("small", TEXT.muted)}">If you have any questions about this receipt, contact us at <a href="mailto:support@pulsepay.com.ng" style="color:${EMAIL_BRAND.coralInk};text-decoration:none;font-weight:600;">support@pulsepay.com.ng</a>.</p>`;
}

export function pill(label: string, tone: ToneName): string {
  const t = TONE[tone];
  // Coloured words, no capsule, as in Kuda's emails.
  return `<span style="color:${t.fg};font-family:${FONT.sans};font-size:12px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;line-height:1.5;">${escapeHtml(label)}</span>`;
}

export function infoRow(
  label: string,
  value: string,
  opts: { mono?: boolean; html?: boolean; rawLabel?: boolean } = {},
): string {
  const face = opts.mono ? `font-family:${FONT.mono};letter-spacing:0.02em;` : `font-family:${FONT.sans};`;
  const shown = opts.html ? value : escapeHtml(value);
  const shownLabel = opts.rawLabel ? label : escapeHtml(label);
  return `<tr>
    <td class="pp-rowlabel" style="padding:12px 0;border-bottom:1px solid ${EMAIL_BRAND.line};font-family:${FONT.sans};font-size:13px;line-height:1.5;color:${TEXT.muted};">${shownLabel}</td>
    <td class="pp-rowvalue" style="padding:12px 0;border-bottom:1px solid ${EMAIL_BRAND.line};font-size:13px;line-height:1.5;font-weight:600;color:${TEXT.heading};text-align:right;${face}">${shown}</td>
  </tr>`;
}

export function infoTable(rows: string): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:0 0 ${SPACE.lg};">${rows}</table>`;
}

export function notice(
  tone: ToneName,
  body: string,
  opts: { title?: string; html?: boolean } = {},
): string {
  const t = TONE[tone];
  const title = opts.title
    ? `<div style="margin:0 0 4px;font-family:${FONT.sans};font-size:13px;font-weight:700;color:${t.fg};">${escapeHtml(opts.title)}</div>`
    : "";
  const text = opts.html ? body : escapeHtml(body);
  // Plain text, no box, as in Kuda's emails. Caution and critical keep their colour on the words.
  const colour = tone === "neutral" ? TEXT.body : t.fg;
  return `<div style="margin:0 0 ${SPACE.lg};">${title.replace(`color:${t.fg}`, `color:${colour}`)}<div style="font-family:${FONT.sans};font-size:${TYPE.body.size};line-height:${TYPE.body.lh};color:${colour};">${text}</div></div>`;
}

export function securityNotice(body: string, opts: { html?: boolean } = {}): string {
  return notice("neutral", body, { title: "Keep your account safe", html: opts.html });
}

export function button(href: string, label: string): string {
  return `<table role="presentation" class="pp-btn" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:${SPACE.sm} 0 ${SPACE.lg};">
    <tr><td align="left">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0">
        <tr><td bgcolor="${EMAIL_BRAND.coral}" align="center" style="background:${EMAIL_BRAND.coral};border-radius:${RADIUS.sm};">
          <a href="${href}" style="display:inline-block;padding:13px 28px;font-family:${FONT.sans};font-size:15px;font-weight:600;line-height:1.2;color:${TEXT.onBrand};text-decoration:none;">${escapeHtml(label)}</a>
        </td></tr>
      </table>
    </td></tr>
  </table>`;
}

export function secondaryButton(href: string, label: string): string {
  return `<table role="presentation" class="pp-btn" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${SPACE.lg};">
    <tr><td align="left">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0">
        <tr><td bgcolor="${SURFACE.card}" align="center" style="background:${SURFACE.card};border:1px solid ${EMAIL_BRAND.line};border-radius:${RADIUS.sm};">
          <a href="${href}" style="display:inline-block;padding:12px 24px;font-family:${FONT.sans};font-size:14px;font-weight:600;line-height:1.2;color:${TEXT.heading};text-decoration:none;">${escapeHtml(label)}</a>
        </td></tr>
      </table>
    </td></tr>
  </table>`;
}

export function codePanel(caption: string, code: string): string {
  // The code on its own line, large and bold, with no box around it.
  return `<div class="pp-code" style="margin:0 0 ${SPACE.lg};">
      <div style="font-family:${FONT.sans};font-size:34px;font-weight:800;letter-spacing:6px;color:${TEXT.heading};line-height:1.2;">${escapeHtml(code)}</div>
      <div style="margin:6px 0 0;${cssOf("small", TEXT.muted)}">${escapeHtml(caption)}</div>
    </div>`;
}

export function pillRow(label: string, tone: ToneName): string {
  return `<div style="margin:0 0 ${SPACE.md};">${pill(label, tone)}</div>`;
}

export function divider(): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:${SPACE.lg} 0;"><tr><td style="border-top:1px solid ${EMAIL_BRAND.line};font-size:0;line-height:0;">&nbsp;</td></tr></table>`;
}

export function closingNote(text: string): string {
  return `<p style="margin:${SPACE.md} 0 0;${cssOf("small", TEXT.muted)}">${escapeHtml(text)}</p>`;
}

/** Staff and operator alerts: same frame, labelled as internal, details as a table. */
export function internalAlert(opts: {
  tone: ToneName;
  title: string;
  summary: string;
  rows: Array<[string, string]>;
  footnote?: string;
}): string {
  return shell(
    section(
      pillRow(opts.tone === "critical" ? "Critical" : opts.tone === "caution" ? "Warning" : "Notice", opts.tone) +
        headline(opts.title) +
        lede(opts.summary) +
        infoTable(opts.rows.map(([k, v]) => infoRow(k, v)).join("")) +
        (opts.footnote ? closingNote(opts.footnote) : ""),
    ),
    { preheader: opts.summary, label: "Internal alert" },
  );
}
