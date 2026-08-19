/**
 * A screen wrapped in `<Layout>` must not draw its own back control.
 *
 * ## What was wrong
 *
 * `Layout` renders a `<` chevron in the page header for every sub-page. Several
 * screens ALSO rendered an inline "← Back" of their own as the first thing in the
 * content area — directly beneath the chevron. The customer reported it with
 * screenshots of "Send money" and "Upgrade to Tier 2": two back arrows, stacked,
 * a few pixels apart, sometimes doing two different things (the chevron fell back
 * to `window.history.back()` and left the page, while the inline one stepped back
 * within a wizard).
 *
 * The fix in every case is the same: delete the inline control and, where the
 * screen navigates within itself using component state, pass `onBack` to `Layout`
 * so the one remaining chevron does the right thing at each depth. That is what
 * `Layout`'s `onBack` prop was added for — see its docstring.
 *
 * ## Why this test reads source
 *
 * Following the established convention in this directory (see
 * `transfer-internal-account-routing.test.ts` and `security-messaging.test.ts`):
 * these pages have no test harness that can mount them — they pull in React
 * Query, wouter, auth and wallet hooks — and mounting them all to count buttons
 * would test the mocks more than the code. What is being protected here is a
 * source-level rule, so it is asserted at source level.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");

/**
 * Screens that render inside `<Layout>` and therefore already have a chevron.
 *
 * Deliberately NOT listed, because they render their own shell and have no
 * header chevron to duplicate: Login, Signup, ForgotPassword, AdminLogin,
 * Features, and `VirtualCards`' full-screen PIN gate (which renders instead of
 * the page, outside `<Layout>`, and would otherwise have no way out at all).
 *
 * The three security screens WERE originally excluded here on the assumption that
 * they render their own shell. Reading them showed the opposite: all three render
 * `<Layout>` and drew their own arrow underneath its chevron, so they had the exact
 * duplicate this file exists to prevent. They are covered now.
 */
const LAYOUT_WRAPPED_PAGES = [
  "pages/Transfer.tsx",
  "pages/KYC.tsx",
  "pages/TransactionDetails.tsx",
  "pages/TicketDetail.tsx",
  "pages/Dashboard.tsx",
  "features/kyc/Tier2Wizard.tsx",
  "features/support/CreateTicket.tsx",
  "features/security/AppLockScreen.tsx",
  "features/security/BiometricScreen.tsx",
  "features/security/PinScreen.tsx",
];

/** The file with comments and imports removed, so only real code is inspected. */
function code(relPath: string): string {
  return readFileSync(join(SRC, relPath), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
}

describe("Layout-wrapped screens render exactly one back control — the header chevron", () => {
  it.each(LAYOUT_WRAPPED_PAGES)("%s renders no back-arrow icon of its own", (page) => {
    const source = code(page);
    /*
     * `ArrowLeftRight` is the transfer icon and is not a back control, so the
     * match is anchored on the JSX element rather than the identifier.
     */
    expect(source).not.toMatch(/<ArrowLeft[\s/>]/);
    expect(source).not.toMatch(/<ChevronLeft[\s/>]/);
  });

  it.each(LAYOUT_WRAPPED_PAGES)("%s renders no inline arrow-led Back label", (page) => {
    const source = code(page);
    // The typographic form of the same thing: "← Back" as page content.
    expect(source).not.toMatch(/[>\s]←\s*Back/);
  });

  it.each(LAYOUT_WRAPPED_PAGES)("%s keeps no back link beside the header title", (page) => {
    const source = code(page);
    // The removed controls, by the test ids they were reachable through. Named
    // individually so a reintroduction is unambiguous rather than approximate.
    for (const id of [
      "button-tier2-back",
      "button-otp-back",
      "button-back-to-checklist",
      "btn-back-support",
      "btn-cancel-create-ticket",
      "app-lock-back-btn",
      "biometric-back-btn",
      "pin-back-btn",
    ]) {
      expect(source).not.toContain(`data-testid="${id}"`);
    }
  });
});

describe("a dead-end state may still offer a way out", () => {
  /*
   * The distinction this test pins down: a "Back to …" button inside a
   * not-found or error state is NOT the duplicate being removed. The header
   * chevron is present there too, but that screen has nothing else on it to act
   * on, so the explicit route out earns its place. It is asserted rather than
   * merely allowed, so a later sweep does not delete it as collateral — and
   * counted, because a second occurrence would mean an inline back link has
   * returned to the main content.
   */
  it.each([
    ["pages/TransactionDetails.tsx", "Back to Transactions"],
    ["pages/TicketDetail.tsx", "Back to support"],
  ])("%s keeps exactly one %s escape, in its not-found state", (page, label) => {
    const source = code(page);
    expect(source.split(label).length - 1).toBe(1);
  });
});

describe("the screens that navigate within themselves hand Layout an onBack", () => {
  /*
   * Removing an inline back button is only safe if the chevron can reach the same
   * place. On these screens `window.history.back()` cannot: the step lives in
   * component state, so history would leave the page. Each therefore passes its
   * own handler, and these assertions stop the inline button being "restored"
   * later because the chevron appeared broken.
   */
  it("Transfer drives its step order from the header chevron", () => {
    const source = readFileSync(join(SRC, "pages", "Transfer.tsx"), "utf8");
    expect(source).toContain("<Layout onBack={goBack}>");
    // ...and the first step still has somewhere to go, or the chevron is a no-op.
    expect(source).toContain("window.history.back()");
  });

  it("KYC drives the Tier 2 wizard's own step-back from the header chevron", () => {
    const source = readFileSync(join(SRC, "pages", "KYC.tsx"), "utf8");
    expect(source).toContain("tier2BackRef");
    expect(source).toMatch(/<Layout onBack=\{\(\) => \(tier2BackRef\.current/);
    expect(source).toContain("backRef={tier2BackRef}");
  });

  it("the security screens hand Layout their own onBack", () => {
    // SecurityCenter navigates by component state, so history would leave the
    // security area rather than returning to its menu.
    for (const screen of ["AppLockScreen", "BiometricScreen", "PinScreen"]) {
      const source = readFileSync(join(SRC, "features", "security", `${screen}.tsx`), "utf8");
      expect(source, screen).toMatch(/<Layout onBack=\{onBack\}/);
    }
  });

  it("a forced PIN setup has NO back control, not merely a redirected one", () => {
    /*
     * The subtle part, and the reason `hideBack` exists.
     *
     * Omitting `onBack` does not hide Layout's chevron — it falls back to
     * `window.history.back()`. So the obvious-looking `onBack={isForceSetup ?
     * undefined : onBack}` would hand a customer who MUST set a PIN the exact
     * escape the old conditional button was written to deny. `hideBack` removes
     * the control instead of repointing it.
     */
    const pin = readFileSync(join(SRC, "features", "security", "PinScreen.tsx"), "utf8");
    expect(pin).toContain("hideBack={isForceSetup}");
    expect(pin).not.toMatch(/onBack=\{isForceSetup \?/);

    const layout = readFileSync(join(SRC, "components", "Layout.tsx"), "utf8");
    expect(layout).toContain("{!hideBack && (");
  });

  it("Tier2Wizard publishes goBack instead of drawing its own button", () => {
    const source = readFileSync(join(SRC, "features", "kyc", "Tier2Wizard.tsx"), "utf8");
    expect(source).toContain("backRef.current = goBack");
    expect(source).not.toContain('data-testid="button-tier2-back"');
  });
});
