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

const EMAIL = fs.readFileSync(path.resolve(__dirname, "..", "email.ts"), "utf8");

/** Comments stripped — this file's own docblocks quote the markup they replaced. */
const CODE = EMAIL.replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "")
  .replace(/<!--[\s\S]*?-->/g, "");

describe("no email links into the web app or the mobile app", () => {
  it("contains no anchor pointing at pulsepay.com.ng", () => {
    const offenders = [...CODE.matchAll(/<a href="(https:\/\/pulsepay\.com\.ng[^"]*)"/g)].map(
      (m) => m[1],
    );
    expect(
      offenders,
      `these emails link into the product: ${offenders.join(", ")}. Transactional mail does ` +
        `not send the customer anywhere — it teaches them to click links in messages claiming ` +
        `to be from PulsePay, which is the reflex phishing depends on.`,
    ).toEqual([]);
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
  it("password reset still carries its link", () => {
    // Without it the email cannot do the one thing it exists for.
    expect(CODE).toContain('<a href="${resetLink}"');
  });

  it("the admin invitation still carries its link", () => {
    expect(CODE).toContain('<a href="${inviteLink}"');
  });

  it("every other anchor is a mailto", () => {
    /*
     * The complete inventory. A `mailto:` opens a mail client, not a browser, and the
     * address is the one the customer would reply to anyway.
     */
    const hrefs = [...CODE.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1]!);
    const unexpected = hrefs.filter(
      (h) => !h.startsWith("mailto:") && h !== "${resetLink}" && h !== "${inviteLink}",
    );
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
     */
    expect(CODE).toMatch(/never ask you[\s\S]{0,80}PIN, password or a one-time code/);
  });
});
