/**
 * The page a customer sees after pressing unsubscribe.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this exists
 *
 * `POST /api/email/unsubscribe/:token` existed and worked; there was no GET, so a customer who opened
 * the `List-Unsubscribe` URL in a browser — by long-pressing it, copying it, or using a client that
 * navigates rather than posting — got a **404**. Somebody who has just asked to stop receiving mail
 * and been shown a Not Found page reasonably concludes it failed, and their next move is the spam
 * button. That suppresses the address AND damages the sending domain's reputation for every other
 * customer, so the missing page had a cost well beyond the one person.
 *
 * ## Why the GET only confirms
 *
 * It must not perform the opt-out. Link scanners, corporate mail gateways and preview panes fetch
 * every URL in a message; a GET that unsubscribed would opt customers out of mail they never opened.
 * So the GET renders a button and the button POSTs — which is also exactly what RFC 8058 one-click
 * does from the mail client's own chrome, so both paths converge on the same handler.
 *
 * ## It discloses nothing
 *
 * No address, no name, no indication of whether the token is valid — an invalid token renders the
 * identical page. The token is the only credential (an unsubscribe has to work for somebody who
 * cannot sign in), so a page that distinguished "unknown token" from "valid token" would be an oracle
 * for probing them.
 *
 * ## Why the markup is hand-written here rather than reusing the email components
 *
 * Because this is a WEB page, and the email components are built for the opposite constraints —
 * table-based layout, inline styles only, no media queries in `<head>` that matter, no JavaScript.
 * Reusing them would mean shipping Outlook conditionals and `role="presentation"` tables to a
 * browser. It uses the same TOKENS, so it looks like the email it came from without pretending to be
 * one.
 */
import { EMAIL_BRAND, FONT, RADIUS, SURFACE, TEXT } from "./theme.js";
import { escapeHtml, OPERATING_COMPANY } from "./components.js";

export function unsubscribeLandingHtml(opts: { token: string; state: "confirm" | "done" }): string {
  const { token, state } = opts;
  const done = state === "done";

  /*
   * The form POSTs to the same URL. No JavaScript: this page has to work in a stripped-down in-app
   * browser, and a customer trying to leave a mailing list should not be blocked by a script failing
   * to load. A plain form submit is the most compatible thing there is.
   */
  const action = `/api/email/unsubscribe/${encodeURIComponent(token)}`;

  const body = done
    ? `
      <h1>You have been unsubscribed</h1>
      <p>You will not receive further PulsePay announcements or marketing emails.</p>
      <p class="keep"><strong>Alerts about your account and your money will continue.</strong>
        Transaction receipts, security notices and anything required by law are not marketing, and
        switching them off is not something we can do — they are how you know what is happening to
        your money.</p>
      <p class="quiet">Changed your mind? You can turn announcements back on in the PulsePay app, under
        Settings.</p>`
    : `
      <h1>Unsubscribe from PulsePay announcements</h1>
      <p>Confirm below and we will stop sending you announcements and marketing emails.</p>
      <form method="POST" action="${escapeHtml(action)}">
        <button type="submit">Unsubscribe me</button>
      </form>
      <p class="keep"><strong>Alerts about your account and your money will continue.</strong>
        Transaction receipts, security notices and anything required by law are not marketing.</p>
      <p class="quiet">Nothing has changed yet &mdash; you have to press the button. We ask because
        some email systems open links automatically, and that must not unsubscribe you by accident.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${done ? "Unsubscribed" : "Unsubscribe"} &middot; PulsePay</title>
<meta name="robots" content="noindex,nofollow">
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px 16px; background: ${SURFACE.page};
    font-family: ${FONT.sans}; color: ${TEXT.heading};
    -webkit-text-size-adjust: 100%;
  }
  .card {
    max-width: 520px; margin: 40px auto; background: ${SURFACE.card};
    border: 1px solid ${EMAIL_BRAND.line}; border-radius: ${RADIUS.lg};
    padding: 32px 28px;
  }
  .mark {
    display: inline-block; background: ${EMAIL_BRAND.coral}; color: ${TEXT.onBrand};
    font-size: 18px; font-weight: 800; letter-spacing: -0.4px;
    padding: 10px 18px; border-radius: ${RADIUS.md}; margin-bottom: 24px;
  }
  h1 { margin: 0 0 12px; font-size: 21px; line-height: 1.35; font-weight: 700; }
  p { margin: 0 0 14px; font-size: 15px; line-height: 1.65; color: ${TEXT.muted}; }
  .keep { color: ${TEXT.body}; }
  .quiet { font-size: 13px; color: ${TEXT.faint}; }
  button {
    display: block; width: 100%; margin: 24px 0 20px; padding: 14px 24px;
    background: ${EMAIL_BRAND.coral}; color: ${TEXT.onBrand};
    font-family: ${FONT.sans}; font-size: 15px; font-weight: 700;
    border: 0; border-radius: ${RADIUS.md}; cursor: pointer;
  }
  .footer {
    margin: 20px auto 0; max-width: 520px; text-align: center;
    font-size: 12px; line-height: 1.7; color: ${TEXT.faint};
  }
  .footer a { color: ${EMAIL_BRAND.coralInk}; font-weight: 600; text-decoration: none; }
  @media (max-width: 520px) { .card { margin: 16px auto; padding: 24px 20px; } }
</style>
</head>
<body>
  <div class="card">
    <div class="mark">PulsePay</div>${body}
  </div>
  <!--
    The entity name comes from the same constant the email footer uses. It was written out as
    "ENICE Group" here and in the footer independently, which is two places for one legal disclosure
    to be wrong in.
  -->
  <p class="footer">Operated by ${OPERATING_COMPANY}. Need assistance?
    <a href="mailto:support@pulsepay.com.ng">support@pulsepay.com.ng</a></p>
</body>
</html>`;
}
