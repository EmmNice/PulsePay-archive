/**
 * The account name is resolved by typing, and the copy says only useful things.
 *
 * ## What was wrong
 *
 * Two complaints about the same field.
 *
 * 1. On the bank-transfer flow, entering a number produced "This isn't a PulsePay
 *    account. Choose the recipient's bank and we'll confirm the account name." The
 *    customer had just chosen Bank Transfer, so the first sentence told them
 *    nothing and read as a rejection of the number they had typed.
 * 2. The name only appeared when the stars aligned, and the customer's own words
 *    were: "make sure when account number is been added it automatically bring out
 *    name and bank." Nothing should have to be pressed.
 *
 * So: the neutral case says what is still needed and nothing about what the
 * account is not; a PulsePay match is offered as the better route rather than
 * announced as a fact; and the lookup fires off the keystrokes, debounced, because
 * `/api/transfers/resolve-account` is rate-limited by `accountLookupLimiter` and
 * every provider name enquiry is billable.
 *
 * Source-level, matching this directory's convention — see the note in
 * `transfer-internal-account-routing.test.ts`, whose behaviour this must not break.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = readFileSync(join(import.meta.dirname, "..", "pages", "Transfer.tsx"), "utf8");
const MOBILE_ROOT = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile", "app");
const MOBILE_EXTERNAL = readFileSync(join(MOBILE_ROOT, "send-external.tsx"), "utf8");
const MOBILE_INTERNAL = readFileSync(join(MOBILE_ROOT, "send-internal.tsx"), "utf8");

const SCREENS: [string, string][] = [
  ["web Transfer", WEB],
  ["mobile send-external", MOBILE_EXTERNAL],
  ["mobile send-internal", MOBILE_INTERNAL],
];

describe("the lookup runs on its own", () => {
  it.each(SCREENS)("%s resolves through /resolve-account, not a manual verify step", (_n, src) => {
    expect(src).toContain("/api/transfers/resolve-account");
  });

  it.each(SCREENS)("%s debounces so typing cannot spam a rate-limited endpoint", (_n, src) => {
    // 500ms. Long enough to absorb a corrected last digit, short enough that the
    // name appears while the customer is still looking at the field.
    expect(src).toMatch(/setTimeout\([\s\S]{0,200}?,\s*500\)/);
  });

  it.each(SCREENS)("%s does not fire before the number is complete", (_n, src) => {
    // A partial number cannot resolve, so asking is a wasted billable call.
    expect(src).toMatch(/length !== 10|\{10\}/);
  });

  it("web re-runs when either the number or the chosen bank changes", () => {
    // The name belongs to the pair. The same digits at another bank are another
    // account, and the previous name must not survive the change.
    expect(WEB).toContain("}, [accountNumber, selectedBank]);");
  });

  it("mobile re-runs when either the number or the chosen bank changes", () => {
    expect(MOBILE_EXTERNAL).toContain("}, [accountNumber, bankCode]);");
  });
});

describe("the external flow does not comment on what the account is not", () => {
  it.each([
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ])("%s never renders the 'isn't a PulsePay account' phrasing", (_n, src) => {
    expect(src).not.toMatch(/isn't a PulsePay account/i);
    expect(src).not.toMatch(/is not a PulsePay account/i);
  });

  it.each([
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ])("%s asks for the bank instead", (_n, src) => {
    expect(src).toContain("Select the recipient's bank and we'll confirm the account name.");
  });

  it.each([
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ])("%s offers the free route rather than stating a fact about the account", (_n, src) => {
    expect(src).toContain("This is a PulsePay account — send instantly and free instead?");
    // The old wording, which described the account and buried the benefit.
    expect(src).not.toContain("PulsePay account — instant and free.");
  });
});

describe("a lookup that fails leaves the customer able to act", () => {
  it.each(SCREENS)("%s keeps the reason on screen with a retry", (_n, src) => {
    // Not a toast alone: a toast disappears and takes the only explanation for an
    // empty account-name field with it.
    expect(src).toMatch(/resolveError/);
    expect(src).toMatch(/Try again|retryResolve/);
  });

  /*
   * Both clients must SHOW that the lookup is running, because it runs by itself: with
   * no button to press, an empty space where the name should be reads as a broken app.
   *
   * They now do it differently, so this is asserted per-client rather than as one shared
   * string. Mobile moved the in-flight state inside the account bar as a skeleton sized
   * to the resolved name card, so the bar does not resize when the answer lands; web
   * still uses the text line. What is guarded is the property — there is a visible
   * in-flight state driven by `verifyLoading` — not the particular wording, which is
   * what made this test fail on a change that improved the thing it was protecting.
   */
  it.each([
    ["web Transfer", WEB],
    ["mobile send-internal", MOBILE_INTERNAL],
  ] as [string, string][])("%s says the lookup is running", (_n, src) => {
    expect(src).toContain("Checking account name…");
  });

  it("mobile renders an in-flight state for the lookup", () => {
    // A skeleton rather than a sentence, but still gated on the same flag.
    expect(MOBILE_EXTERNAL).toMatch(/verifyLoading \?/);
    expect(MOBILE_EXTERNAL).toContain('testID="transfer-resolving"');
  });

  it("mobile does not resize the bar when the name arrives", () => {
    /*
     * The reason the skeleton exists at all. Both the placeholder and the resolved card
     * carry the same `minHeight`, so the layout is stable across the transition — a bar
     * that grows by 58px the instant a name lands moves the amount field under the
     * customer's thumb.
     */
    const skeleton = MOBILE_EXTERNAL.match(/skeletonCard: \{[^}]*\}/)?.[0] ?? '';
    const resolved = MOBILE_EXTERNAL.match(/resolvedCard: \{[^}]*\}/)?.[0] ?? '';
    expect(skeleton, 'skeletonCard style not found').not.toBe('');
    expect(resolved, 'resolvedCard style not found').not.toBe('');
    const height = (s: string) => s.match(/minHeight: (\d+)/)?.[1];
    expect(height(skeleton)).toBeDefined();
    expect(height(skeleton)).toBe(height(resolved));
  });
});


/**
 * The name appears without a bank being chosen first.
 *
 * ## The report
 *
 * "I added account number and the name didn't appear automatic please fix all
 * this." Reported against mobile, where the two guards were:
 *
 *   if (accountNumber.length !== 10 || !bankCode) return;      // resolveAccount
 *   if (accountNumber.length !== 10 || !bankCode) { … return }  // debounce effect
 *
 * So mobile asked nothing at all until a bank had been selected. Web never had the
 * bank requirement, which is why the same flow worked there — the two clients had
 * silently diverged on the same endpoint.
 *
 * ## Why the bank is genuinely not needed
 *
 * `/api/transfers/resolve-account` checks `virtual_accounts` BEFORE it spends a
 * provider name enquiry. For a PulsePay destination the bank is irrelevant — the
 * account lives in our own table — so it resolves with no bank at all. Only when
 * the number is NOT one of ours does the server need to know which institution to
 * ask, and it says so explicitly with `needsBank: true` rather than guessing.
 *
 * Mobile declared `needsBank` in its response type and never read it, so even had
 * the call been made, the reply would have fallen through to the generic failure
 * branch and told the customer their account "could not be confirmed" when in truth
 * nothing had been checked.
 */
describe("the bank is not required to look up a name", () => {
  /*
   * Only the two screens that HAVE a bank field. `send-internal` is the
   * PulsePay-to-PulsePay flow: it has no bank concept at all and already sent no
   * bank code, so asserting these of it would be asserting the absence of a feature
   * it never had.
   */
  const BANKED: [string, string][] = [
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ];

  it.each(BANKED)("%s does not gate the lookup on a bank being selected", (_n, src) => {
    // The exact guard that caused this. Both halves of it on mobile — the function
    // and the debounce effect — plus a defence against it reappearing on web.
    expect(src).not.toMatch(/accountNumber\.length\s*!==\s*10\s*\|\|\s*!bankCode/);
    expect(src).not.toMatch(/accountNumber\.length\s*!==\s*10\s*\|\|\s*!selectedBank/);
  });

  it.each(BANKED)("%s still refuses to ask on fewer than 10 digits", (_n, src) => {
    // The one guard that must stay: a partial number cannot resolve, and asking is
    // a billable provider call and a hit against accountLookupLimiter.
    expect(src).toMatch(/accountNumber\.length\s*!==\s*10/);
  });

  it("mobile send-internal gates on a 10-digit number too", () => {
    expect(MOBILE_INTERNAL).toMatch(/\/\^\\d\{10\}\$\//);
  });

  it.each(BANKED)("%s omits the bank code rather than sending it blank", (_n, src) => {
    // A missing bankCode means "internal lookup only, then tell me if you need
    // one". An empty string is a bank code the server would try to use.
    expect(src).toMatch(/\.\.\.\((?:selectedBank|bankCode)\s*\?\s*\{\s*bankCode/);
  });

  it.each(BANKED)("%s reads the server's needsBank instead of inferring it", (_n, src) => {
    expect(src).toMatch(/needsBank/);
  });

  it("mobile drives the 'choose a bank' hint from needsBank, not from !bankCode", () => {
    /*
     * The distinction is the whole fix. Keyed off `!bankCode`, the hint shows the
     * moment ten digits are typed — including for a PulsePay number that resolves
     * with no bank whatsoever, which is exactly the case being reported. Keyed off
     * the server's answer, it appears only once the internal lookup has come back
     * empty.
     */
    expect(MOBILE_EXTERNAL).toMatch(/\)\s*:\s*needsBank\s*\?/);
    expect(MOBILE_EXTERNAL).not.toMatch(/accountNumber\.length\s*===\s*10\s*&&\s*!bankCode\s*\?/);
  });
});

describe("a late response cannot overwrite a newer one", () => {
  it.each(SCREENS)("%s tracks which (number, bank) pair a result belongs to", (_n, src) => {
    /*
     * The debounce stops most overlap, not all of it: type ten digits, let the
     * request leave, then pick a bank, and the first reply is still in flight when
     * the second starts. Nothing orders them, so a late bankless reply can land
     * after the bank-specific one and display the wrong account holder's name for
     * the pair now on screen.
     *
     * Removing the bank requirement makes this MORE likely, not less — there are
     * now two requests where before there was one, and the first fires earlier.
     * Showing the wrong beneficiary is the single thing this lookup exists to
     * prevent.
     */
    expect(src).toMatch(/resolveRequestToken/);
  });

  it.each([
    ["mobile send-external", MOBILE_EXTERNAL],
    ["mobile send-internal", MOBILE_INTERNAL],
  ])("%s discards a stale result rather than applying it", (_n, src) => {
    expect(src).toMatch(/resolveRequestToken\.current\s*!==\s*token/);
  });

  it("send-internal needs this MORE than the others, because it sets the destination", () => {
    /*
     * On the external screen a stale reply shows the wrong name and the customer can
     * still see the bank and number they typed. On the internal screen the resolved
     * result becomes `recipient` — the userId the money is actually sent to. A late
     * reply there is a transfer to the wrong person, not a cosmetic error.
     */
    expect(MOBILE_INTERNAL).toMatch(/resolveRequestToken/);
    const at = MOBILE_INTERNAL.indexOf("resolveRequestToken.current !== token");
    expect(at).toBeGreaterThan(-1);
    // The guard must sit BEFORE setRecipient, not after it.
    expect(at).toBeLessThan(MOBILE_INTERNAL.indexOf("setRecipient({"));
  });

  it.each([
    ["mobile send-external", MOBILE_EXTERNAL, "setVerifyLoading"],
    ["mobile send-internal", MOBILE_INTERNAL, "setLookupLoading"],
  ])("%s lets only the newest lookup clear the spinner", (_n, src, setter) => {
    // A stale response clearing it would hide the fact that a newer enquiry is
    // still running, so the screen looks settled on an answer that is not final.
    expect(src).toMatch(
      new RegExp(`resolveRequestToken\\.current\\s*===\\s*token\\)\\s*${setter}\\(false\\)`),
    );
  });

  it.each([
    ["mobile send-external", MOBILE_EXTERNAL],
    ["mobile send-internal", MOBILE_INTERNAL],
  ])("%s abandons the in-flight lookup when the number stops being valid", (_n, src) => {
    // Otherwise a reply for a number the customer has since edited is applied to
    // the number now in the field.
    expect(src).toMatch(/resolveRequestToken\.current\s*=\s*''/);
  });
});
