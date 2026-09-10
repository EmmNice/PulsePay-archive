/**
 * Security mail comes from a security address, and the masthead needs no image.
 *
 * ## 1. The sender
 *
 * A password reset arrived from `info@pulsepay.com.ng` — the mailbox support staff work out
 * of, and the address a customer would use to ask a question. That is the wrong sender for
 * the one class of message an attacker most wants to imitate.
 *
 * Every bank uses a dedicated security sender and the reason is teachable: a customer who
 * learns that password resets, sign-in alerts and verification codes ALWAYS come from
 * `security@` has a rule they can apply to a suspicious email. "It came from the same
 * address as everything else" is not a rule. It also means a compromised support or
 * marketing mailbox cannot be used to send something that looks like a credential email.
 *
 * The call sites are enumerated here deliberately. `send.ts` argues — correctly — that
 * "remember to call the right function" has an invisible failure mode and cannot be tested
 * in general. But this set is small, closed and nameable, so it can be, and a new security
 * email that forgets the sender will fail this file rather than shipping quietly.
 *
 * ## 2. The masthead
 *
 * The header was an `<img>` of the brand mark. On instruction it is back to a coral banner
 * set in type, and that is the more robust choice for transactional mail: remote images are
 * blocked by default for a first-time sender in Gmail and Outlook, and the mark carried
 * `alt=""` on purpose — so when it is blocked the masthead loses its only graphic and shows
 * a gap. Type cannot be blocked, cannot fail to load, and does not depend on a CDN path
 * surviving a deploy.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "..");

function read(...rel: string[]): string {
  return fs.readFileSync(path.join(SRC, ...rel), "utf8");
}

/** Comments stripped: the docblocks quote the addresses and the markup they replaced. */
function code(...rel: string[]): string {
  return read(...rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

/* ── The sender ────────────────────────────────────────────────────────────────── */

describe("the security sender exists and is its own identity", () => {
  const config = read("email", "config.ts");

  it("is a security mailbox, not the support one", () => {
    expect(config).toContain("security@pulsepay.com.ng");
  });

  it("carries a display name that says so", () => {
    /*
     * Most inbox clients show the display name and hide the address, so a sender that
     * differs only in the local part is invisible to the customer it is meant to teach.
     */
    expect(config).toMatch(/PulsePay Security <security@/);
  });

  it("does not chain its default to EMAIL_FROM", () => {
    /*
     * The same trap `transactionalFrom` documents: every existing deployment sets
     * `EMAIL_FROM=…info@…`, so a default that chained to it would keep sending password
     * resets from the support mailbox while appearing to have been changed.
     */
    const getter = config.slice(config.indexOf("get securityFrom()"));
    const body = getter.slice(0, getter.indexOf("},"));
    expect(body).toContain("DEFAULT_SECURITY_FROM");
    expect(body).not.toContain("emailConfig.from");
  });

  it("is overridable per deployment", () => {
    expect(config).toContain('env("EMAIL_FROM_SECURITY")');
  });
});

describe("every security-class email uses it", () => {
  /**
   * The closed set. Each entry is an anchor unique to one `sendEmail` call, and the
   * assertion is that `securityFrom` appears in the same call.
   */
  const SECURITY_SENDS: Array<[string, string, string]> = [
    ["localAuth.ts", '"Reset your PulsePay password"', "password reset"],
    ["localAuth.ts", '"New Sign-In to Your PulsePay Account"', "sign-in alert"],
    ["localAuth.ts", '"Your PulsePay Password Was Changed"', "password changed"],
    ["localAuth.ts", '"Your PulsePay account is scheduled to close"', "closure notice"],
    ["contactVerification.ts", 'EMAIL_SUBJECTS[channel', "verification / PIN-reset code"],
  ];

  it.each(SECURITY_SENDS)("%s — %s is sent from security@", (file, anchor) => {
    const src = code(file);
    const at = src.indexOf(anchor);
    expect(at, `could not find ${anchor} in ${file}`).toBeGreaterThan(-1);
    /*
     * Windowed around the anchor rather than searched file-wide: the file contains several
     * security sends, and a file-wide match would pass as long as ANY of them set the
     * sender. Each call has to set it for itself.
     */
    const call = src.slice(Math.max(0, at - 400), at + 400);
    expect(
      call,
      `the ${anchor} email does not set from: emailConfig.securityFrom — it will go out ` +
        `from the support mailbox, which is the sender a customer cannot learn a rule from.`,
    ).toContain("emailConfig.securityFrom");
  });

  it("checks a meaningful number of sends", () => {
    expect(SECURITY_SENDS.length).toBeGreaterThanOrEqual(5);
  });
});

/* ── The masthead ──────────────────────────────────────────────────────────────── */

describe("the masthead needs nothing to load", () => {
  /*
   * ── NOW READ FROM `email/components.ts` ────────────────────────────────────────
   *
   * The lock-up moved there with the rest of the design system, and was renamed `lockup` — it was
   * only ever called by the shell, so leaving a copy in `email.ts` would have been a dead second
   * masthead waiting to diverge. The assertions are unchanged in substance; only the file and the
   * palette identifier differ, since `components.ts` imports `EMAIL_BRAND` directly rather than
   * through `email.ts`'s local `BRAND` alias.
   */
  const components = code("email/components.ts");
  const lockup = (() => {
    const at = components.indexOf("function lockup");
    expect(at, "the masthead lock-up is not where this test expects it").toBeGreaterThan(-1);
    return components.slice(at, components.indexOf("\n}", at));
  })();

  it("renders no remote image", () => {
    /*
     * The whole point. A blocked image left the masthead with a gap, and `alt=""` — correct
     * for avoiding a duplicated wordmark — meant there was not even a fallback word.
     */
    expect(lockup).not.toContain("<img");
    expect(lockup).not.toContain("BRAND_MARK_URL");
    // And the constant itself is gone from the layer, not merely unreferenced here.
    expect(code("email.ts")).not.toContain('const BRAND_MARK_URL =');
  });

  it("is the brand coral, set in type", () => {
    expect(lockup).toContain("EMAIL_BRAND.coral");
    expect(lockup).toContain("PulsePay");
  });

  it("sets the colour as a bgcolor ATTRIBUTE as well as a style", () => {
    // Outlook renders through Word, which drops `background` on a table cell. Every filled
    // surface in these templates carries both for that reason.
    expect(lockup).toMatch(/bgcolor="\$\{EMAIL_BRAND\.coral\}"/);
  });
});

/* ── The receipt rows ──────────────────────────────────────────────────────────── */

describe("a receipt email reads the way somebody checks a receipt", () => {
  const email = code("email.ts");
  const rows = (() => {
    const at = email.indexOf("function receiptDetails");
    return email.slice(at, email.indexOf("</table>`", at));
  })();

  it("leads with the counterparty, not the reference", () => {
    /*
     * Reference was FIRST. It is a 36-character UUID that wraps onto three lines on a
     * phone, so every receipt opened with a wall of hex above the facts the customer
     * wanted — who, when, did it work.
     */
    expect(rows.indexOf("recipientLabel")).toBeLessThan(rows.indexOf('"Reference"'));
  });

  it("puts the reference last, where a lookup key belongs", () => {
    expect(rows.lastIndexOf('"Reference"')).toBeGreaterThan(rows.indexOf('"Status"'));
  });

  it("shows the counterparty's full name as given", () => {
    // Not truncated, not initialised. The receipt is proof of who was paid.
    expect(rows).toContain("escapeHtml(opts.recipientName)");
  });

  it("does not print the wallet balance", () => {
    /*
     * Same reason it came off the in-app receipt and the exported PDF, and it matters most
     * here: an email is the copy most likely to be forwarded, screenshotted, or left open
     * on a shared screen. Proving a ₦500 transfer should not disclose what is left.
     */
    expect(rows).not.toContain("Wallet balance");
    expect(rows).not.toContain("opts.balance");
  });

  it("still masks an account number wherever one appears", () => {
    expect(rows).toContain("masked");
  });
});

/* ── The receipt button says what it does ──────────────────────────────────────── */

describe("a receipt email carries no button at all", () => {
  const email = code("email.ts");

  /*
   * This block asserted the OPPOSITE an hour ago, and the change is worth recording rather
   * than quietly overwriting.
   *
   * The button read "Download PDF receipt" and opened `/transaction/:id` behind
   * authentication — a sign-in screen, not a file. The first fix relabelled it "View receipt
   * in PulsePay", which was honest. The instruction was then to remove it outright, along
   * with every other link into the web or mobile app.
   *
   * That is the better answer, and for a reason beyond tidiness: every email teaches a
   * habit, and a receipt with a button teaches the customer to click buttons in messages
   * claiming to be from PulsePay. Nothing is lost — the full receipt, with its share and
   * download actions, is one tap away inside the app.
   *
   * The rule in full, and the two functional links that survive it, live in
   * `emailLinkPolicy.test.ts`.
   */
  it("promises no PDF download", () => {
    expect(email).not.toContain("Download PDF receipt");
  });

  it("does not link to the app instead", () => {
    expect(email).not.toContain("View receipt in PulsePay");
    expect(email).not.toMatch(/<a href="https:\/\/pulsepay\.com\.ng/);
  });

  it("kept no helper for building one", () => {
    expect(email).not.toMatch(/function actionButton\(/);
    expect(email).not.toMatch(/function receiptLink\(/);
  });
});
