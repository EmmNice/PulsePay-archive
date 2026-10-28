import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "..");

function read(...rel: string[]): string {
  return fs.readFileSync(path.join(SRC, ...rel), "utf8");
}

function code(...rel: string[]): string {
  return read(...rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

describe("the security sender exists and is its own identity", () => {
  const config = read("email", "config.ts");

  it("is a security mailbox, not the support one", () => {
    expect(config).toContain("security@pulsepay.com.ng");
  });

  it("carries a display name that says so", () => {
    expect(config).toMatch(/PulsePay Security <security@/);
  });

  it("does not chain its default to EMAIL_FROM", () => {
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

describe("the masthead shows the real mark, and still reads if images are blocked", () => {
  const components = code("email/components.ts");
  const lockup = (() => {
    const at = components.indexOf("function lockup");
    expect(at, "the masthead lock-up is not where this test expects it").toBeGreaterThan(-1);
    return components.slice(at, components.indexOf("\n}", at));
  })();

  it("loads exactly one image, the hosted PulsePay mark, with alt text and a fixed size", () => {
    expect([...lockup.matchAll(/<img\b/g)]).toHaveLength(1);
    expect(lockup).toContain('src="${BRAND_LOGO.src}"');
    expect(lockup).toContain('alt="${BRAND_LOGO.alt}"');
    expect(lockup).toContain('width="${BRAND_LOGO.size}" height="${BRAND_LOGO.size}"');
    expect(code("email/theme.ts")).toContain('src: "https://pulsepay.com.ng/brand/pulsepay-mark-192.png"');
    expect(code("email.ts")).not.toContain("const BRAND_MARK_URL =");
  });

  it("sits on the coral band, set as a bgcolor ATTRIBUTE as well as a style", () => {
    const shell = components.slice(components.indexOf("export function shell"));
    expect(shell).toMatch(/bgcolor="\$\{EMAIL_BRAND\.coral\}"[^>]*background:\$\{EMAIL_BRAND\.coral\}/);
  });
});

describe("a receipt email reads the way somebody checks a receipt", () => {
  const email = code("email.ts");
  const rows = (() => {
    const at = email.indexOf("function receiptDetails");
    return email.slice(at, email.indexOf("</table>`", at));
  })();

  it("leads with the counterparty, not the reference", () => {
    expect(rows.indexOf("recipientLabel")).toBeLessThan(rows.indexOf('"Reference"'));
  });

  it("puts the reference last, where a lookup key belongs", () => {
    expect(rows.lastIndexOf('"Reference"')).toBeGreaterThan(rows.indexOf('"Status"'));
  });

  it("shows the counterparty's full name as given", () => {
    expect(rows).toContain("escapeHtml(opts.recipientName)");
  });

  it("does not print the wallet balance", () => {
    expect(rows).not.toContain("Wallet balance");
    expect(rows).not.toContain("opts.balance");
  });

  it("still masks an account number wherever one appears", () => {
    expect(rows).toContain("masked");
  });
});

describe("a receipt email carries no button at all", () => {
  const email = code("email.ts");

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
