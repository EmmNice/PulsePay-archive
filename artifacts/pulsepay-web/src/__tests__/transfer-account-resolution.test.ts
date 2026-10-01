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
    expect(src).toMatch(/setTimeout\([\s\S]{0,200}?,\s*500\)/);
  });

  it.each(SCREENS)("%s does not fire before the number is complete", (_n, src) => {
    expect(src).toMatch(/length !== 10|\{10\}/);
  });

  it("web re-runs when either the number or the chosen bank changes", () => {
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
    // Not "and free": whether a PulsePay transfer is free is an admin setting (p2p_pricing_mode).
    expect(src).toContain("This is a PulsePay account — send it instantly within PulsePay instead?");
    expect(src).not.toContain("instantly and free");
    expect(src).not.toContain("PulsePay account — instant and free.");
  });
});

describe("a lookup that fails leaves the customer able to act", () => {
  it.each(SCREENS)("%s keeps the reason on screen with a retry", (_n, src) => {
    expect(src).toMatch(/resolveError/);
    expect(src).toMatch(/Try again|retryResolve/);
  });

  it.each([
    ["web Transfer", WEB],
    ["mobile send-internal", MOBILE_INTERNAL],
  ] as [string, string][])("%s says the lookup is running", (_n, src) => {
    expect(src).toContain("Checking account name…");
  });

  it("mobile renders an in-flight state for the lookup", () => {
    expect(MOBILE_EXTERNAL).toMatch(/verifyLoading \?/);
    expect(MOBILE_EXTERNAL).toContain('testID="transfer-resolving"');
  });

  it("mobile does not resize the bar when the name arrives", () => {
    const skeleton = MOBILE_EXTERNAL.match(/skeletonCard: \{[^}]*\}/)?.[0] ?? '';
    const resolved = MOBILE_EXTERNAL.match(/resolvedCard: \{[^}]*\}/)?.[0] ?? '';
    expect(skeleton, 'skeletonCard style not found').not.toBe('');
    expect(resolved, 'resolvedCard style not found').not.toBe('');
    const height = (s: string) => s.match(/minHeight: (\d+)/)?.[1];
    expect(height(skeleton)).toBeDefined();
    expect(height(skeleton)).toBe(height(resolved));
  });
});

describe("the bank is not required to look up a name", () => {
  const BANKED: [string, string][] = [
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ];

  it.each(BANKED)("%s does not gate the lookup on a bank being selected", (_n, src) => {
    expect(src).not.toMatch(/accountNumber\.length\s*!==\s*10\s*\|\|\s*!bankCode/);
    expect(src).not.toMatch(/accountNumber\.length\s*!==\s*10\s*\|\|\s*!selectedBank/);
  });

  it.each(BANKED)("%s still refuses to ask on fewer than 10 digits", (_n, src) => {
    expect(src).toMatch(/accountNumber\.length\s*!==\s*10/);
  });

  it("mobile send-internal gates on a 10-digit number too", () => {
    expect(MOBILE_INTERNAL).toMatch(/\/\^\\d\{10\}\$\//);
  });

  it.each(BANKED)("%s omits the bank code rather than sending it blank", (_n, src) => {
    expect(src).toMatch(/\.\.\.\((?:selectedBank|bankCode)\s*\?\s*\{\s*bankCode/);
  });

  it.each(BANKED)("%s reads the server's needsBank instead of inferring it", (_n, src) => {
    expect(src).toMatch(/needsBank/);
  });

  it("mobile drives the 'choose a bank' hint from needsBank, not from !bankCode", () => {
    expect(MOBILE_EXTERNAL).toMatch(/\)\s*:\s*needsBank\s*\?/);
    expect(MOBILE_EXTERNAL).not.toMatch(/accountNumber\.length\s*===\s*10\s*&&\s*!bankCode\s*\?/);
  });
});

describe("a late response cannot overwrite a newer one", () => {
  it.each(SCREENS)("%s tracks which (number, bank) pair a result belongs to", (_n, src) => {
    expect(src).toMatch(/resolveRequestToken/);
  });

  it.each([
    ["mobile send-external", MOBILE_EXTERNAL],
    ["mobile send-internal", MOBILE_INTERNAL],
  ])("%s discards a stale result rather than applying it", (_n, src) => {
    expect(src).toMatch(/resolveRequestToken\.current\s*!==\s*token/);
  });

  it("send-internal needs this MORE than the others, because it sets the destination", () => {
    expect(MOBILE_INTERNAL).toMatch(/resolveRequestToken/);
    const at = MOBILE_INTERNAL.indexOf("resolveRequestToken.current !== token");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(MOBILE_INTERNAL.indexOf("setRecipient({"));
  });

  it.each([
    ["mobile send-external", MOBILE_EXTERNAL, "setVerifyLoading"],
    ["mobile send-internal", MOBILE_INTERNAL, "setLookupLoading"],
  ])("%s lets only the newest lookup clear the spinner", (_n, src, setter) => {
    expect(src).toMatch(
      new RegExp(`resolveRequestToken\\.current\\s*===\\s*token\\)\\s*${setter}\\(false\\)`),
    );
  });

  it.each([
    ["mobile send-external", MOBILE_EXTERNAL],
    ["mobile send-internal", MOBILE_INTERNAL],
  ])("%s abandons the in-flight lookup when the number stops being valid", (_n, src) => {
    expect(src).toMatch(/resolveRequestToken\.current\s*=\s*''/);
  });
});
