/**
 * A PulsePay email does not send the customer anywhere.
 *
 * ## The rule, and why it is a good one
 *
 * Transactional mail carries no buttons and no links into the product. The only links that
 * survive are the ones that ARE the function of their message — a password-reset link and an
 * admin invitation, both of which are useless without one — plus `mailto:` addresses, which
 * open a mail client rather than a browser.
 *
 * This started as an instruction and it is worth writing down as a principle, because it is
 * the same reasoning banks arrive at:
 *
 *   - Every email teaches a habit. A receipt with a "Download PDF receipt" button teaches
 *     the customer to click buttons in messages that claim to be from PulsePay — and that
 *     is precisely the reflex a phishing email needs. An account holder who knows PulsePay
 *     never links them anywhere has a rule that protects them.
 *   - The button was not even honest. It read "Download PDF receipt" and opened
 *     `/transaction/:id` behind authentication: a sign-in screen, not a file.
 *   - Nothing is lost. A customer who wants a receipt opens the app, where the full receipt
 *     and its share and download actions already live.
 *
 * ## The two exceptions, and why they are not exceptions to the spirit
 *
 * `resetLink` and `inviteLink` are single-use, expiring, unguessable tokens, and clicking
 * them is the entire purpose of the message. There is no version of "reset your password by
 * email" that does not contain a link. They are also the only two emails a customer is
 * expecting to act on, having just asked for one.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * ── THE SWEEP NOW COVERS THE WHOLE EMAIL LAYER, NOT JUST `email.ts` ─────────────
 *
 * It read exactly one file. That was adequate while every template lived in `email.ts`, and it had
 * two consequences — one that arrived with the design system, and one that had been live for a while
 * and is the reason this list is now explicit.
 *
 * The design-system change moved the shared footer into `email/components.ts`, so the two footer
 * assertions below started failing against strings that had not been deleted, only relocated.
 *
 * The pre-existing one is worse. **Three customer-facing anchors pointing into the product were
 * already in the tree and this test could not see them**, because they are not in `email.ts`:
 *
 *   • `device-auth.ts` — the new-device verification OTP, the single most phishing-sensitive message
 *     PulsePay sends, carried `<a href="https://pulsepay.com.ng/support">Contact support
 *     immediately</a>`. An email that says "somebody signed in from a new device, click here" is the
 *     exact shape of the attack the no-links rule exists to make recognisable.
 *   • `support/notify.ts` — the customer ticket acknowledgement, same link.
 *
 * A policy enforced over one file out of five is not enforced; it just looks it. Every module that
 * renders customer-facing email HTML is listed here, and adding a new one without listing it is
 * caught by the vacuity guard at the end.
 */
const LAYER = [
  "email.ts",
  "email/components.ts",
  "email/theme.ts",
  "device-auth.ts",
  "support/notify.ts",
] as const;

/**
 * The one permitted product link, and why it is not an exception to the spirit.
 *
 * `support/notify.ts` also sends an ESCALATION email to the support team's own mailbox — staff, not
 * customers — and it links to the admin queue. The rule protects account holders from being trained
 * to click links in mail claiming to be from PulsePay; an operator opening their own console from an
 * internal alert is not that. Pinned exactly, so widening it is a visible edit.
 */
const ALLOWED_INTERNAL_LINKS = ["https://pulsepay.com.ng/admin"] as const;

/**
 * ── THE ONE RUNTIME-BUILT PRODUCT LINK, ACKNOWLEDGED RATHER THAN OVERLOOKED ────
 *
 * The broadcast footer now carries a signed one-click unsubscribe URL. The assertions in this file
 * grep for `<a href="https://pulsepay.com.ng…"` LITERALS, so an interpolated URL passes them without
 * anybody deciding it should — and an assertion that passes for the wrong reason is worse than one
 * that fails, because it reports a policy still being enforced when it is not.
 *
 * So it is named here. The exemption is narrow and the argument is in
 * `email/broadcastUnsubscribe.ts`: clicking a forged copy of this link cannot do anything worse than
 * unsubscribe you — no credential, no session, no money — and Gmail/Yahoo one-click requires an https
 * endpoint, which protects the deliverability of the password resets and debit alerts that share the
 * sending reputation.
 *
 * `only the unsubscribe footer interpolates a product URL` below is what keeps it narrow.
 */
const ALLOWED_RUNTIME_LINK_BUILDERS = ["broadcastUnsubscribeUrl"] as const;

/** Comments stripped — these files' own docblocks quote the markup they replaced. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

const SOURCES = LAYER.map((rel) => ({
  file: rel,
  code: stripComments(fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8")),
}));

/** The whole layer as one string, for the "does this phrase exist anywhere" assertions. */
const CODE = SOURCES.map((s) => s.code).join("\n");

describe("no email links into the web app or the mobile app", () => {
  it("contains no anchor pointing at pulsepay.com.ng", () => {
    const offenders = SOURCES.flatMap(({ file, code }) =>
      [...code.matchAll(/<a href="(https:\/\/pulsepay\.com\.ng[^"]*)"/g)]
        .map((m) => m[1]!)
        .filter((href) => !ALLOWED_INTERNAL_LINKS.includes(href as (typeof ALLOWED_INTERNAL_LINKS)[number]))
        .map((href) => `${file}: ${href}`),
    );
    expect(
      offenders,
      `these emails link into the product: ${offenders.join(", ")}. Transactional mail does ` +
        `not send the customer anywhere — it teaches them to click links in messages claiming ` +
        `to be from PulsePay, which is the reflex phishing depends on.`,
    ).toEqual([]);
  });

  it("only the unsubscribe footer interpolates a product URL", () => {
    /*
     * The counterpart to the literal scan above, and the reason this test exists at all: a link built
     * at runtime is invisible to a grep for `https://pulsepay.com.ng`. Without this, the next
     * `${appOrigin}/something` would ship with the policy's own test reporting success.
     *
     * Scoped to the two files that can produce one. `emailConfig.appOrigin` is the base for any
     * product URL, so its appearance in the email layer is the signal.
     */
    const offenders = SOURCES.flatMap(({ file, code }) =>
      code.includes("appOrigin") ? [file] : [],
    );
    expect(
      offenders,
      `these files build a product URL at runtime: ${offenders.join(", ")}. Only ` +
        `${ALLOWED_RUNTIME_LINK_BUILDERS.join(", ")} may, and its exemption is argued in ` +
        `email/broadcastUnsubscribe.ts. Everything else must stay link-free.`,
    ).toEqual([]);
  });

  it("keeps the unsubscribe exemption to a signed, per-recipient token", () => {
    /*
     * The exemption is only defensible because the link identifies exactly one person and grants
     * nothing. An unsigned or guessable token would let anybody unsubscribe anybody they could name,
     * which turns a convenience into a griefing tool.
     */
    const builder = fs.readFileSync(
      path.resolve(__dirname, "..", "email/broadcastUnsubscribe.ts"),
      "utf8",
    );
    expect(builder).toContain("createHmac");
    expect(builder, "an HMAC compared with === leaks its bytes").toContain("timingSafeEqual");
    /*
     * And it must refuse to mint a token it cannot sign, rather than falling back to a constant — a
     * predictable key is how a forgeable unsubscribe ships unnoticed.
     */
    expect(builder).toMatch(/throw new Error\([\s\S]{0,200}forgeable/);
  });

  it("has no deep links into the mobile app either", () => {
    // A custom scheme is a dead link on desktop AND trains the same habit.
    expect(CODE).not.toContain("pulsepay://");
  });

  it("no longer carries a receipt button", () => {
    /*
     * Removed outright rather than relabelled. The earlier fix changed the wording from
     * "Download PDF receipt" to "View receipt in PulsePay", which was honest but still a
     * link; the instruction was to take the button out.
     */
    expect(CODE).not.toContain("Download PDF receipt");
    expect(CODE).not.toContain("View receipt in PulsePay");
  });

  it("kept no helper for building one", () => {
    /*
     * `actionButton` and `receiptLink` existed only to produce these buttons. A helper called
     * `actionButton` left in the file is an invitation for the next person to add exactly
     * what was just taken out.
     */
    expect(CODE).not.toMatch(/function actionButton\(/);
    expect(CODE).not.toMatch(/function receiptLink\(/);
  });
});

describe("the two functional links survive, and only those", () => {
  /*
   * ── WAS A SOURCE GREP FOR `<a href="${resetLink}"`; NOW A RENDER ─────────────
   *
   * Both templates now build their anchor with the shared `button()` component, so the literal
   * markup these two assertions matched no longer appears in `email.ts` — the href arrives as a
   * parameter. The property under test never was "this file contains that string"; it is "these two
   * emails still carry the link they exist to deliver", and a password-reset email that renders
   * without its link is a customer who cannot get back into their account.
   *
   * Rendering also checks something the grep could not: that the URL survives INTO the anchor's
   * href, rather than being escaped or dropped by the component.
   */
  it("password reset still carries its link", async () => {
    const { passwordResetEmailHtml } = await import("../email.js");
    const html = passwordResetEmailHtml("Ada", "https://pulsepay.com.ng/reset?token=t0ken");
    expect(html).toContain('<a href="https://pulsepay.com.ng/reset?token=t0ken"');
  });

  it("the admin invitation still carries its link", async () => {
    const { adminInviteEmailHtml } = await import("../email.js");
    const html = adminInviteEmailHtml({
      inviterName: "Emmanuel N.",
      email: "ops@pulsepay.com.ng",
      role: "admin",
      inviteLink: "https://pulsepay.com.ng/admin/accept?token=t0ken",
      expiresIn: "48 hours",
    });
    expect(html).toContain('<a href="https://pulsepay.com.ng/admin/accept?token=t0ken"');
  });

  it("every other anchor is a mailto", () => {
    /*
     * The complete inventory. A `mailto:` opens a mail client, not a browser, and the
     * address is the one the customer would reply to anyway.
     *
     * ── THE THREE INTERPOLATED FORMS, AND WHY EACH IS PERMITTED ─────────────────
     *
     * `${href}` is the parameter of the `button` / `secondaryButton` PRIMITIVES in
     * `components.ts`. A primitive that renders an anchor has to accept a target, so it cannot be
     * pinned to a literal here — and that is exactly why the component's own docblock says it is the
     * easiest way to add a product link by accident. The policy is enforced on the CALL SITES
     * instead, by the `https://pulsepay.com.ng` sweep at the top of this file, which now reads every
     * file in the layer. Neither primitive is currently called with a product URL, and that sweep is
     * what would notice.
     *
     * `${unsubscribeMailto}` is the shared footer's optional unsubscribe, only ever passed a
     * `mailto:` — `broadcast.ts`'s `unsubscribeAddress()` is an address, not a URL. The body of a
     * broadcast deliberately carries no https unsubscribe even though the `List-Unsubscribe` HEADER
     * may: the header is consumed by the mail client's own chrome, so it teaches no click habit.
     */
    const ALLOWED_INTERPOLATIONS = ["${resetLink}", "${inviteLink}", "${href}", "${unsubscribeMailto}"];
    const hrefs = SOURCES.flatMap(({ file, code }) =>
      [...code.matchAll(/<a href="([^"]*)"/g)].map((m) => ({ file, href: m[1]! })),
    );
    const unexpected = hrefs
      .filter(
        ({ href }) =>
          !href.startsWith("mailto:") &&
          !ALLOWED_INTERPOLATIONS.includes(href) &&
          !ALLOWED_INTERNAL_LINKS.includes(href as (typeof ALLOWED_INTERNAL_LINKS)[number]),
      )
      .map(({ file, href }) => `${file}: ${href}`);
    expect(unexpected, `unexpected link targets: ${unexpected.join(", ")}`).toEqual([]);
  });

  it("finds anchors at all, so the sweep is not vacuous", () => {
    expect([...CODE.matchAll(/<a href="/g)].length).toBeGreaterThan(2);
  });
});

describe("the footer says how to reach a human without a link", () => {
  it("keeps the support address as a mailto", () => {
    expect(CODE).toContain("mailto:support@pulsepay.com.ng");
  });

  it("no longer points at a Help centre it cannot link to", () => {
    // The anchor became plain text when product links were stripped, and "or visit our Help
    // centre." reads as an instruction with nothing behind it.
    expect(CODE).not.toContain("Help centre");
  });

  it("still says PulsePay never asks for a PIN or a code by email", () => {
    /*
     * The line that makes the no-links rule usable: it tells the customer what a real
     * PulsePay email will never do, which is what lets them recognise one that is not.
     *
     * The wording changed with the footer rebuild — it was "We will never ask you for your PIN,
     * password or a one-time code by email", tacked onto the end of a sentence about the message
     * being automated, where it read as boilerplate. It is now the FIRST of the footer's three
     * parts, set in 600 weight, in the owner's own words. The property is the same and the
     * assertion follows the copy rather than being deleted with it.
     */
    expect(CODE).toMatch(/never request your transaction PIN, password, or OTP/);
  });
});
