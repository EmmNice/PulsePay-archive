/**
 * The PulsePay email component library. Every automated email is composed from these.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was wrong, precisely
 *
 * `email.ts` already had a shared shell — 44 of 46 templates called `emailWrapper` — so this is not
 * a rescue from copy-pasted HTML. The gaps the audit actually found were narrower and worse:
 *
 *   1. **Nothing was responsive.** `<table width="540">`, and `grep "@media"` over the whole email
 *      layer returned ZERO. A 540px fixed table in a 360px viewport does not reflow: the client
 *      either scales the message down — 14px body copy renders around 9px — or scrolls sideways.
 *      There was a `viewport` meta tag with nothing responsive to act on. That was every email, on
 *      every phone.
 *   2. **`display:inline-flex` in nine templates.** Flexbox does not exist in Outlook, and the
 *      file's own comments say so. Those status blocks fell back to inline, losing their gap and
 *      alignment.
 *   3. **No button primitive.** Three hand-written buttons, none carrying a `bgcolor` ATTRIBUTE, so
 *      all three rendered white-on-white in Outlook — which drops `background` on a cell. The
 *      masthead had this right; the buttons did not. One of them still carried a `:hover` in a
 *      `<style>` block, in indigo, from a palette retired two rethemes ago.
 *   4. **Eleven ad-hoc panel palettes** for four semantic states, including three different ambers
 *      for the same "caution" block.
 *
 * ## The composition rule
 *
 * `shell()` takes SECTIONS. A template's job is to choose sections and fill them with copy — never
 * to open a `<table>`, pick a padding, or write a hex. Anything a template cannot express with a
 * component is a missing component.
 *
 * ## Constraints these components are built to respect
 *
 * These are not preferences; each is enforced by an existing test and each has a reason recorded in
 * the codebase:
 *
 *   • **No remote images, and no data URIs.** The masthead is the brand colour with the wordmark set
 *     in TYPE. Gmail and Outlook block remote images on a first-time sender, so a logo `<img>` is
 *     exactly what a new customer does not see — and a security email must survive images-off.
 *   • **No links into the product.** Only `mailto:`, the password-reset link and the admin
 *     invitation. Transactional mail that teaches "click the button in the email" is training
 *     customers for the phishing message that imitates it.
 *   • **No gradients.** Outlook renders through Word, which does not support `linear-gradient` at
 *     all — a gradient background resolves to nothing, and white text on it disappears.
 *   • **No emoji.** They render as tofu in some clients and as a toy in the rest.
 */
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

/**
 * HTML-escape a value that came from a person or a provider.
 *
 * Not optional politeness. The audit found `firstName` interpolated RAW into about 25 templates —
 * only the three receipts and a handful of others escaped it. A customer whose name contains `&` or
 * `<` (a mis-parsed form field, a paste, a deliberate probe) corrupts the message from that point
 * on, and an admin reading a support-ticket email gets whatever the reporter typed rendered as
 * markup.
 *
 * Every component here escapes what it is given, so a template cannot forget. The two exceptions
 * are named `*Html` and documented at their call sites.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The responsive stylesheet, and the ONLY `<style>` block in the system.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why a `<style>` block at all, when everything else is inline
 *
 * Because a media query cannot be expressed inline. That is the whole reason, and it is why the
 * rest of the layer stays inline: Gmail strips `<style>` in some contexts and Outlook desktop
 * ignores media queries entirely, so anything load-bearing must ALSO be inline. These rules are
 * therefore strictly corrective — every element already renders correctly with the stylesheet
 * removed, and the media query only narrows padding and type on a small viewport.
 *
 * Test that claim by deleting this block: the emails stay branded, readable and correctly laid out
 * at 600px. That is the contract, and `email-design-system.test.ts` asserts it.
 *
 * ## `color-scheme: light` — declining automatic dark mode, deliberately
 *
 * Gmail, Outlook.com and iOS Mail will invert an email's colours themselves if not told otherwise,
 * and they do it by heuristics — often re-colouring some backgrounds and not the text on them.
 * On a receipt that means an amount panel whose background flips while the ink stays dark, i.e. the
 * single most important number in the message becomes unreadable.
 *
 * A hand-built dark theme is the better answer and is not free: it needs a second palette, and
 * `prefers-color-scheme` in a `<style>` block does not reach the clients that most aggressively
 * invert. Declaring `light` is honest about what has been designed and tested. It is a documented
 * gap, not an oversight.
 */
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

/**
 * The hidden inbox preview line.
 *
 * Without one, Gmail and Apple Mail take the first readable text in the body — which for every
 * template is the masthead — so an inbox of PulsePay mail reads "PulsePay", "PulsePay", "PulsePay"
 * beside every subject, and a ₦200 airtime receipt is indistinguishable from a card being frozen.
 *
 * The trailing run of zero-width non-joiners is load-bearing, not decoration: it fills the rest of
 * the preview buffer so the client does not append the start of the visible body, producing "Your
 * card is ready PulsePay Hi Ada". Every property is needed — `display:none` alone is ignored by
 * several clients.
 */
function preheaderBlock(text: string): string {
  if (!text) return "";
  const filler = "&#8204;&nbsp;".repeat(60);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${escapeHtml(text)}${filler}</div>`;
}

/**
 * The masthead: the brand colour, full width, wordmark set in type.
 *
 * `bgcolor` as an ATTRIBUTE as well as a style because Outlook renders through Word and drops
 * `background` on a table cell — without the attribute this is white text on white.
 */
function lockup(): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td bgcolor="${EMAIL_BRAND.coral}" align="center" style="background:${EMAIL_BRAND.coral};border-radius:${RADIUS.md};padding:22px 24px;">
              <span style="font-family:${FONT.sans};font-size:26px;font-weight:800;letter-spacing:-0.5px;color:${TEXT.onBrand};">PulsePay</span>
            </td>
          </tr>
        </table>`;
}

/**
 * The registered operating company, named once.
 *
 * It was written as "ENICE Group" in the footer, on the unsubscribe page and in the statement PDF.
 * A legal disclosure has to name the entity that actually exists, and it has to be the same string
 * everywhere it appears, so it is a constant rather than three literals.
 */
export const OPERATING_COMPANY = "ENICE Technology Limited";

/**
 * The copyright year, resolved when the message is rendered.
 *
 * Not a literal. A hardcoded year is correct for a few months and then quietly wrong on every
 * email the system sends, and nobody is assigned to notice — the same class of rot as a hardcoded
 * fee. An archived email keeps the year it was sent in, which is what a copyright notice means.
 */
function copyrightYear(): string {
  return String(new Date().getFullYear());
}

/**
 * THE footer. Three parts, in one band, identical on every message PulsePay sends.
 *
 * ## What this replaced
 *
 * The old footer was two paragraphs — a support line and a run-on legal/security line — and the
 * broadcast template then wrote a THIRD block of its own above them. The result, on the one
 * template where the footer is most of the visible message:
 *
 *   1. "…email support@pulsepay.com.ng with the subject Unsubscribe…"  (broadcast's own paragraph)
 *   2. "Questions? Email support@pulsepay.com.ng."                     (shared footer, line 1)
 *   3. "Automated notification… We will never ask you for your PIN…"   (shared footer, line 2)
 *
 * The support address appeared TWICE, three sentences apart, and the security warning was tacked
 * onto the end of a sentence about automation where nobody would read it. Reported as looking like
 * nothing had changed — fairly, because on that template the footer IS the design.
 *
 * ## Why three parts and not one paragraph
 *
 * Each part answers a different question, and a customer arrives with only one of them:
 *
 *   A. Security — is this email genuine? First, because it is the one line that protects them, and
 *      a warning below the legal boilerplate is a warning nobody reads.
 *   B. Support — how do I reach a human?
 *   C. Legal — who sent this, and under what entity?
 *
 * Hairline dividers between them, so the block reads as three answers rather than a wall. Bordered
 * top and bottom so the band is visibly a footer and not the end of the content.
 *
 * ## The colours are not decoration
 *
 * `#F9FAFB` on a neutral hairline, deliberately cool against the warm card above it: the footer
 * should be legible and ignorable, and tinting it with the brand made it compete with the content.
 * `TEXT.muted` (`#6B7280`) is 5.1:1 on that background, so "compact" does not mean "unreadable" —
 * the previous legal line was `TEXT.faint` (`#9CA3AF`), which is 2.5:1 and fails WCAG AA outright.
 *
 * @param unsubscribeMailto Set ONLY for optional broadcast mail. See `shell()`.
 */
function footerRow(unsubscribeMailto?: string): string {
  const part = (top: boolean) =>
    `margin:0;padding:${top ? `${SPACE.md} 0 0` : "0"};${top ? `border-top:1px solid ${TONE.neutral.line};` : ""}font-family:${FONT.sans};`;

  /*
   * The unsubscribe rides with the legal part rather than becoming a fourth block, because it IS a
   * legal disclosure for bulk mail and because a fourth divider would undo the point of three.
   *
   * It stays a `mailto:`. A hosted one-click page is the conventional choice and is refused by the
   * link policy: a customer trained to click "unsubscribe" in a PulsePay email is a customer
   * trained to click a forged one. Mail clients that offer a native control read the
   * `List-Unsubscribe` header the outbox worker adds, which is also a mailto.
   *
   * The sentence that used to spell out "email this address with the subject Unsubscribe" is gone —
   * that is an instruction, and a link does the same job in three words. What is NOT dropped is the
   * assurance that account and money alerts continue, because the reason `users.broadcastOptOutAt`
   * exists is that opting out of announcements must not silently opt someone out of being told
   * their money moved.
   */
  /*
   * Its own line, not appended to the copyright sentence.
   *
   * Inline was the first attempt and rendering it settled the question: at 420px the paragraph broke
   * as "…ENICE Technology Limited. Unsubscribe / from announcements." — the link split from the words
   * that say what it unsubscribes FROM, in the middle of a legal notice. It also made part C three
   * lines and the busiest of the three, which is the wrong emphasis for boilerplate and defeats the
   * point of dividing the footer up.
   *
   * A `<p>` inside the same section, with no divider above it, so this stays three parts.
   */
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

/**
 * The message shell.
 *
 * @param sections One or more `<tr>` rows, normally built with `section()`.
 * @param opts.preheader Inbox preview line. Every template should supply one.
 * @param opts.unsubscribeMailto Adds the unsubscribe sentence to the footer. Set ONLY for optional
 *   marketing/broadcast mail. Security, authentication and transactional mail must not carry it —
 *   an unsubscribe control on the message that protects an account invites "block these", and some
 *   clients act on a `List-Unsubscribe` without asking the customer.
 *
 * ## The two Outlook conditionals
 *
 * Outlook does not support `max-width` on a table, so on its own `width="100%"` would let the card
 * span a maximised window — 1400px of 14px text on one line. The `<!--[if mso | IE]>` wrapper gives
 * only Outlook a fixed 600px table to sit inside; every other client sees an HTML comment. This is
 * the standard hybrid technique and it is why the card can be fluid without a fixed width.
 */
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

/** A content band inside the shell. Templates put their copy in one of these. */
export function section(inner: string): string {
  return `<tr><td class="pp-gutter" style="padding:${LAYOUT.GUTTER} ${LAYOUT.GUTTER} ${SPACE.xl};">${inner}</td></tr>`;
}

/**
 * The headline.
 *
 * Always an `h1`, at one size. Nine templates used `h2` for what is structurally the message's only
 * heading, which is both a visual inconsistency and wrong for a screen reader.
 */
export function headline(text: string): string {
  return `<h1 class="pp-h1" style="margin:0 0 ${SPACE.sm};${cssOf("h1", TEXT.heading)}">${escapeHtml(text)}</h1>`;
}

/** The opening sentence under the headline. One size, one colour. */
export function lede(text: string): string {
  return `<p style="margin:0 0 ${SPACE.lg};${cssOf("lede", TEXT.muted)}">${escapeHtml(text)}</p>`;
}

/**
 * A body paragraph.
 *
 * `html` accepts pre-built markup for the few places a sentence must carry emphasis or a `mailto:`.
 * It is the escape hatch, named so it is obvious at the call site that escaping is the caller's job.
 */
export function paragraph(text: string, opts: { html?: boolean; muted?: boolean } = {}): string {
  const colour = opts.muted === false ? TEXT.body : TEXT.muted;
  const body = opts.html ? text : escapeHtml(text);
  return `<p style="margin:0 0 ${SPACE.md};${cssOf("body", colour)}">${body}</p>`;
}

/** Inline CSS for a type step. Thin wrapper so components read declaratively. */
function cssOf(step: keyof typeof TYPE, colour: string): string {
  const t = TYPE[step] as { size: string; weight: string; lh: string; tracking?: string };
  return (
    `font-family:${FONT.sans};font-size:${t.size};font-weight:${t.weight};` +
    `line-height:${t.lh};color:${colour};` +
    (t.tracking ? `letter-spacing:${t.tracking};text-transform:uppercase;` : "")
  );
}

/**
 * The headline amount panel — the number the customer opened the email to see.
 *
 * A bordered tint, never a coloured slab. The brand fill is reserved for the one thing a customer
 * is meant to press, and a saturated rectangle behind an amount is the house style of a marketing
 * blast rather than a bank.
 *
 * The style string is byte-identical to the panel this replaces because
 * `premium-receipts.test.ts` pins it exactly — deliberately, so a redesign has to notice it is
 * changing the most important element on a receipt.
 */
export function amountPanel(label: string, amount: string): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:${SPACE.lg} 0;border:1px solid ${EMAIL_BRAND.line};border-radius:${RADIUS.md};background:${SURFACE.panel};">
    <tr><td style="padding:22px 24px;text-align:center;">
      <div style="${cssOf("eyebrow", TEXT.muted)}">${escapeHtml(label)}</div>
      <div class="pp-display" style="margin-top:7px;${cssOf("display", TEXT.heading)}">${escapeHtml(amount)}</div>
    </td></tr>
  </table>`;
}

/**
 * A status pill.
 *
 * `display:inline-block`, never `inline-flex`. Nine templates used `inline-flex` with `gap`, which
 * Outlook and several mobile clients do not implement — the gap collapsed and the pill sat flush
 * against its neighbour.
 */
export function pill(label: string, tone: ToneName): string {
  const t = TONE[tone];
  return `<span style="display:inline-block;padding:4px 11px;border:1px solid ${t.line};background:${t.bg};color:${t.fg};border-radius:${RADIUS.pill};font-family:${FONT.sans};font-size:11px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;">${escapeHtml(label)}</span>`;
}

/**
 * One label/value row. `mono` for anything read aloud or typed back.
 *
 * @param opts.html     The VALUE is pre-built markup. Off by default, so a new caller is safe.
 * @param opts.rawLabel The LABEL is pre-built markup too. Needed because existing callers pass
 *   already-escaped labels such as `"Date &amp; time"`; escaping those again renders the entity
 *   itself to the customer.
 */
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

/** Wraps `infoRow`s. Rows that are empty strings are dropped by the caller, not here. */
export function infoTable(rows: string): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin:0 0 ${SPACE.lg};">${rows}</table>`;
}

/**
 * A semantic notice block: the one component that carries a non-brand colour.
 *
 * Replaces eleven hand-rolled panel palettes — including three different ambers for the same
 * caution state, and border widths that alternated between 1px and 2px for no reason anyone
 * recorded. Four tones, closed set.
 *
 * `title` is optional because roughly half the existing panels were a single sentence.
 */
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

/**
 * The security reminder used by authentication and money-movement mail.
 *
 * Its own component rather than a `notice()` call at 20 sites, so the wording is identical
 * everywhere. Inconsistent anti-phishing copy is worse than none: a customer who has read three
 * different versions has no phrase to recognise.
 */
export function securityNotice(body: string, opts: { html?: boolean } = {}): string {
  return notice("neutral", body, { title: "Security", html: opts.html });
}

/**
 * The primary call to action.
 *
 * Table-based with `bgcolor` on the CELL, because Outlook drops `background` from a style attribute
 * on a table cell. The three buttons this replaces had no `bgcolor` at all and were therefore white
 * text on a white cell in Outlook — invisible, on the one element the message exists to have pressed.
 *
 * `href` is NOT escaped as HTML text but is quoted into the attribute; callers pass either a
 * `mailto:` or one of the two permitted product links. There is no variant that links into the app:
 * `emailLinkPolicy.test.ts` refuses those, and this component would be the easiest way to add one
 * by accident.
 */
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

/** A quieter secondary action, for the rare email with two. Outlined, never a second brand fill. */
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

/**
 * A one-time code, set to be read off a screen and typed into another device.
 *
 * Monospace, wide tracking, and large — but NOT selectable-hostile: the digits are plain text so a
 * customer can copy them. The two OTP templates used a bare `font-family:monospace`, which resolves
 * to Courier and looked unrelated to the rest of the message.
 */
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

/**
 * A pill on its own line above the headline — the "eyebrow" the alert family uses.
 *
 * Its own component because those nine templates each hand-rolled it as a `display:inline-flex`
 * container holding an emoji `<span>` and a label `<span>`. Flexbox does not exist in Outlook, so the
 * `gap` collapsed and the emoji sat flush against the text; the emoji itself rendered as tofu in
 * several clients. A pill needs neither — it is one inline-block element with padding.
 */
export function pillRow(label: string, tone: ToneName): string {
  return `<div style="margin:0 0 ${SPACE.md};">${pill(label, tone)}</div>`;
}

/** A hairline divider, for the rare email that needs two distinct blocks in one section. */
export function divider(): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:${SPACE.lg} 0;"><tr><td style="border-top:1px solid ${EMAIL_BRAND.line};font-size:0;line-height:0;">&nbsp;</td></tr></table>`;
}

/** A closing line, quieter than body copy. For "you do not need to do anything" sign-offs. */
export function closingNote(text: string): string {
  return `<p style="margin:${SPACE.md} 0 0;${cssOf("small", TEXT.faint)}">${escapeHtml(text)}</p>`;
}
