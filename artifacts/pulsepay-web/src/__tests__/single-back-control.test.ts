import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");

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

function code(relPath: string): string {
  return readFileSync(join(SRC, relPath), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
}

describe("Layout-wrapped screens render exactly one back control — the header chevron", () => {
  it.each(LAYOUT_WRAPPED_PAGES)("%s renders no back-arrow icon of its own", (page) => {
    const source = code(page);
    expect(source).not.toMatch(/<ArrowLeft[\s/>]/);
    expect(source).not.toMatch(/<ChevronLeft[\s/>]/);
  });

  it.each(LAYOUT_WRAPPED_PAGES)("%s renders no inline arrow-led Back label", (page) => {
    const source = code(page);
    expect(source).not.toMatch(/[>\s]←\s*Back/);
  });

  it.each(LAYOUT_WRAPPED_PAGES)("%s keeps no back link beside the header title", (page) => {
    const source = code(page);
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
  it.each([
    ["pages/TransactionDetails.tsx", "Back to Transactions"],
    ["pages/TicketDetail.tsx", "Back to support"],
  ])("%s keeps exactly one %s escape, in its not-found state", (page, label) => {
    const source = code(page);
    expect(source.split(label).length - 1).toBe(1);
  });
});

describe("the screens that navigate within themselves hand Layout an onBack", () => {
  it("Transfer drives its step order from the header chevron", () => {
    const source = readFileSync(join(SRC, "pages", "Transfer.tsx"), "utf8");
    expect(source).toContain("<Layout onBack={goBack}>");
    expect(source).toContain("window.history.back()");
  });

  it("KYC drives the Tier 2 wizard's own step-back from the header chevron", () => {
    const source = readFileSync(join(SRC, "pages", "KYC.tsx"), "utf8");
    expect(source).toContain("tier2BackRef");
    expect(source).toMatch(/<Layout onBack=\{\(\) => \(tier2BackRef\.current/);
    expect(source).toContain("backRef={tier2BackRef}");
  });

  it("the security screens hand Layout their own onBack", () => {
    for (const screen of ["AppLockScreen", "BiometricScreen", "PinScreen"]) {
      const source = readFileSync(join(SRC, "features", "security", `${screen}.tsx`), "utf8");
      expect(source, screen).toMatch(/<Layout onBack=\{onBack\}/);
    }
  });

  it("a forced PIN setup has NO back control, not merely a redirected one", () => {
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
