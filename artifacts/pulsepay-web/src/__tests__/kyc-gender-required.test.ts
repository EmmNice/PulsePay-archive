import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");

const KYC = readFileSync(join(WEB, "pages", "KYC.tsx"), "utf8");
const MOBILE_BVN = readFileSync(join(MOBILE, "app", "kyc", "bvn.tsx"), "utf8");

describe("web", () => {
  it("blocks the Verify BVN button until a gender is chosen", () => {
    const button = KYC.slice(KYC.indexOf('data-testid="button-verify-bvn"') - 400);
    const disabled = button.slice(button.indexOf("disabled={"), button.indexOf("onClick="));
    expect(disabled).toContain("!gender");
    expect(disabled).toContain("bvn.length !== 11");
    expect(disabled).toContain("!dob");
    expect(disabled).toContain("!phone");
  });

  it("no longer labels the field optional", () => {
    const at = KYC.indexOf("select-kyc-gender");
    const block = KYC.slice(Math.max(0, at - 1200), at);
    const rendered = block.replace(/\{\/\*[\s\S]*?\*\/\}/g, " ");
    expect(rendered).not.toMatch(/\(optional\)/i);
  });

  it("still sends the gender to the server", () => {
    expect(KYC).toContain("...(gender ? { gender } : {})");
  });
});

describe("mobile", () => {
  it("refuses to submit without a gender, and says why", () => {
    const submit = MOBILE_BVN.slice(MOBILE_BVN.indexOf("const submitForm"));
    const body = submit.slice(0, submit.indexOf("tier1.mutate("));
    expect(body).toContain("if (!gender)");
    expect(body).toMatch(/setFormError\(['"][^'"]*gender/i);
  });

  it("checks it in submitForm rather than only disabling the button", () => {
    const submitIdx = MOBILE_BVN.indexOf("const submitForm");
    const genderIdx = MOBILE_BVN.indexOf("if (!gender)", submitIdx);
    const mutateIdx = MOBILE_BVN.indexOf("tier1.mutate(", submitIdx);
    expect(genderIdx).toBeGreaterThan(submitIdx);
    expect(genderIdx).toBeLessThan(mutateIdx);
  });

  it("no longer offers 'Prefer not to say'", () => {
    const live = MOBILE_BVN.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(live).not.toContain("Prefer not to say");
  });

  it("still sends the gender to the server", () => {
    expect(MOBILE_BVN).toContain("...(gender ? { gender } : {})");
  });
});
