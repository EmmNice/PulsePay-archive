import {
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
      .pp-display   { font-size:26px !important; }
      .pp-h1        { font-size:20px !important; }
      .pp-btn a     { display:block !important; }
      .pp-code      { font-size:32px !important; letter-spacing:6px !important; padding:20px 16px !important; }
      /* A label/value row becomes two stacked lines rather than two squeezed columns. */
      .pp-rowlabel  { display:block !important; width:100% !important; padding-bottom:2px !important; border-bottom:0 !important; text-align:left !important; }
      .pp-rowvalue  { display:block !important; width:100% !important; text-align:left !important; }
    }
  </style>`;
}

function preheaderBlock(text: string): string {
  if (!text) return "";
  const filler = "&#8204;&nbsp;".repeat(60);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${escapeHtml(text)}${filler}</div>`;
}

function lockup(): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td bgcolor="${EMAIL_BRAND.coral}" align="center" style="background:${EMAIL_BRAND.coral};border-radius:${RADIUS.md};padding:22px 24px;">
              <span style="font-family:${FONT.sans};font-size:26px;font-weight:800;letter-spacing:-0.5px;color:${TEXT.onBrand};">PulsePay</span>
            </td>
          </tr>
        </table>`;
}

export const OPERATING_COMPANY = "ENICE Technology Limited";

function copyrightYear(): string {
  return String(new Date().getFullYear());
}

function footerRow(unsubscribeMailto?: string): string {
  const part = (top: boolean) =>
    `margin:0;padding:${top ? `${SPACE.md} 0 0` : "0"};${top ? `border-top:1px solid ${TONE.neutral.line};` : ""}font-family:${FONT.sans};`;

  const unsub = unsubscribeMailto
    ? `<p style="margin:${SPACE.sm} 0 0;padding:0;font-family:${FONT.sans};font-size:${TYPE.legal.size};line-height:${TYPE.legal.lh};color:${TEXT.muted};"><a href="${unsubscribeMailto}" style="color:${EMAIL_BRAND.coralInk};text-decoration:underline;font-weight:600;">Unsubscribe</a> from announcements. Alerts about your account and your money continue.</p>`
    : "";

  return `<tr>
          <td class="pp-gutter" bgcolor="${SURFACE.footer}" style="background:${SURFACE.footer};padding:${SPACE.lg} ${LAYOUT.GUTTER};border-top:1px solid ${TONE.neutral.line};border-bottom:1px solid ${TONE.neutral.line};">
            <p style="${part(false)}font-size:${TYPE.footnote.size};line-height:${TYPE.footnote.lh};color:${TEXT.muted};font-weight:600;">PulsePay will never request your transaction PIN, password, or OTP.</p>
            <p style="${part(true)}font-size:${TYPE.footnote.size};line-height:${TYPE.footnote.lh};color:${TEXT.muted};">Need assistance? Contact <a href="mailto:support@pulsepay.com.ng" style="color:${EMAIL_BRAND.coralInk};text-decoration:none;font-weight:600;">support@pulsepay.com.ng</a> or open Help &amp; support in the app.</p>
            <p style="${part(true)}font-size:${TYPE.legal.size};line-height:${TYPE.legal.lh};color:${TEXT.muted};">&copy; ${copyrightYear()} PulsePay, operated by ${OPERATING_COMPANY}.</p>${unsub}
          </td>
        </tr>`;
}

export function shell(
  sections: string,
  opts: { preheader?: string; unsubscribeMailto?: string } = {},
): string {
  return `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="color-scheme" content="light">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no">
${responsiveStyles()}
</head>
<body style="margin:0;padding:0;width:100%;background:${SURFACE.page};font-family:${FONT.sans};">${preheaderBlock(opts.preheader ?? "")}
  <table role="presentation" class="pp-page" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${SURFACE.page};padding:${LAYOUT.PAGE_PAD} 0;">
    <tr><td align="center">
      <!--[if mso | IE]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      <table role="presentation" class="pp-card" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:${LAYOUT.CONTENT_MAX};margin:0 auto;background:${SURFACE.card};border-radius:${RADIUS.lg};border:1px solid ${EMAIL_BRAND.line};box-shadow:0 1px 3px rgba(21,26,33,0.05);">
        <tr>
          <td class="pp-gutter" style="background:${SURFACE.card};padding:26px ${LAYOUT.GUTTER} 22px;border-bottom:1px solid ${EMAIL_BRAND.line};">${lockup()}
          </td>
        </tr>${sections}${footerRow(opts.unsubscribeMailto)}
      </table>
      <!--[if mso | IE]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
}

export function section(inner: string): string {
  return `<tr><td class="pp-gutter" style="padding:${LAYOUT.GUTTER} ${LAYOUT.GUTTER} ${SPACE.xl};">${inner}</td></tr>`;
}

export function headline(text: string): string {
  return `<h1 class="pp-h1" style="margin:0 0 ${SPACE.sm};${cssOf("h1", TEXT.heading)}">${escapeHtml(text)}</h1>`;
}

export function lede(text: string): string {
  return `<p style="margin:0 0 ${SPACE.lg};${cssOf("lede", TEXT.muted)}">${escapeHtml(text)}</p>`;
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

export function amountPanel(label: string, amount: string): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:${SPACE.lg} 0;border:1px solid ${EMAIL_BRAND.line};border-radius:${RADIUS.md};background:${SURFACE.panel};">
    <tr><td style="padding:22px 24px;text-align:center;">
      <div style="${cssOf("eyebrow", TEXT.muted)}">${escapeHtml(label)}</div>
      <div class="pp-display" style="margin-top:7px;${cssOf("display", TEXT.heading)}">${escapeHtml(amount)}</div>
    </td></tr>
  </table>`;
}

export function pill(label: string, tone: ToneName): string {
  const t = TONE[tone];
  return `<span style="display:inline-block;padding:4px 11px;border:1px solid ${t.line};background:${t.bg};color:${t.fg};border-radius:${RADIUS.pill};font-family:${FONT.sans};font-size:11px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;">${escapeHtml(label)}</span>`;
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
    <td class="pp-rowlabel" style="padding:11px 0;border-bottom:1px solid ${EMAIL_BRAND.line};font-family:${FONT.sans};font-size:13px;color:${TEXT.muted};">${shownLabel}</td>
    <td class="pp-rowvalue" style="padding:11px 0;border-bottom:1px solid ${EMAIL_BRAND.line};font-size:13px;font-weight:600;color:${TEXT.heading};text-align:right;${face}">${shown}</td>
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
    ? `<div style="margin:0 0 6px;font-family:${FONT.sans};font-size:12px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;color:${t.fg};">${escapeHtml(opts.title)}</div>`
    : "";
  const text = opts.html ? body : escapeHtml(body);
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:0 0 ${SPACE.lg};border:1px solid ${t.line};border-radius:${RADIUS.md};background:${t.bg};">
    <tr><td style="padding:16px 20px;">${title}<div style="font-family:${FONT.sans};font-size:${TYPE.small.size};line-height:${TYPE.small.lh};color:${t.fg};">${text}</div></td></tr>
  </table>`;
}

export function securityNotice(body: string, opts: { html?: boolean } = {}): string {
  return notice("neutral", body, { title: "Security", html: opts.html });
}

export function button(href: string, label: string): string {
  return `<table role="presentation" class="pp-btn" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${SPACE.lg};">
    <tr><td align="center">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0">
        <tr><td bgcolor="${EMAIL_BRAND.coral}" align="center" style="background:${EMAIL_BRAND.coral};border-radius:${RADIUS.md};">
          <a href="${href}" style="display:inline-block;padding:14px 34px;font-family:${FONT.sans};font-size:15px;font-weight:700;line-height:1.2;color:${TEXT.onBrand};text-decoration:none;">${escapeHtml(label)}</a>
        </td></tr>
      </table>
    </td></tr>
  </table>`;
}

export function secondaryButton(href: string, label: string): string {
  return `<table role="presentation" class="pp-btn" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${SPACE.lg};">
    <tr><td align="center">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0">
        <tr><td bgcolor="${SURFACE.card}" align="center" style="background:${SURFACE.card};border:1px solid ${EMAIL_BRAND.line};border-radius:${RADIUS.md};">
          <a href="${href}" style="display:inline-block;padding:13px 30px;font-family:${FONT.sans};font-size:14px;font-weight:600;line-height:1.2;color:${EMAIL_BRAND.coralInk};text-decoration:none;">${escapeHtml(label)}</a>
        </td></tr>
      </table>
    </td></tr>
  </table>`;
}

export function codePanel(caption: string, code: string): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:0 0 ${SPACE.xl};">
    <tr><td align="center">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${EMAIL_BRAND.line};border-radius:${RADIUS.md};background:${SURFACE.brandTint};">
        <tr><td class="pp-code" style="padding:24px 40px;text-align:center;">
          <div style="margin:0 0 6px;${cssOf("eyebrow", TEXT.muted)}">${escapeHtml(caption)}</div>
          <div style="font-family:${FONT.mono};font-size:38px;font-weight:700;letter-spacing:8px;color:${EMAIL_BRAND.coralInk};line-height:1.2;">${escapeHtml(code)}</div>
        </td></tr>
      </table>
    </td></tr>
  </table>`;
}

export function pillRow(label: string, tone: ToneName): string {
  return `<div style="margin:0 0 ${SPACE.md};">${pill(label, tone)}</div>`;
}

export function divider(): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:${SPACE.lg} 0;"><tr><td style="border-top:1px solid ${EMAIL_BRAND.line};font-size:0;line-height:0;">&nbsp;</td></tr></table>`;
}

export function closingNote(text: string): string {
  return `<p style="margin:${SPACE.md} 0 0;${cssOf("small", TEXT.faint)}">${escapeHtml(text)}</p>`;
}
