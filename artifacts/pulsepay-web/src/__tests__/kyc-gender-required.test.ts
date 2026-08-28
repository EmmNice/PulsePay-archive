/**
 * A customer cannot complete BVN verification without a gender.
 *
 * ## Why this is a test and not just a form tweak
 *
 * 9PSB refuse to open a wallet without one. Their exact response, captured from our
 * sandbox on 2026-08-29:
 *
 *     { "status": "FAILED", "message": "Gender can not be null",
 *       "data": { "creationMessage": "Gender can not be null" } }
 *
 * The field was optional on both clients, on the reasoning that the value is "normally"
 * present on the verified BVN record. When it was not, `toPsbGender` correctly refused to
 * guess — you cannot infer somebody's gender — so provisioning threw `GENDER_REQUIRED`
 * and the customer was left VERIFIED WITH NO ACCOUNT NUMBER, unable to receive money,
 * over a field they had been invited to skip. It was the most frequent provisioning
 * failure on the platform.
 *
 * Note where the fault was NOT: our refusal to guess is correct and stays. The defect was
 * asking for the value optionally while the provider treats it as mandatory.
 *
 * These assertions are deliberately about the SUBMIT GATE, not the label. A form that
 * merely marks the field required while still allowing submission would pass a
 * label-only check and strand exactly the same customers.
 */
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
    // The other three preconditions must still hold — this is an addition, not a swap.
    expect(disabled).toContain("bvn.length !== 11");
    expect(disabled).toContain("!dob");
    expect(disabled).toContain("!phone");
  });

  it("no longer labels the field optional", () => {
    /*
     * The word is what told the customer it was safe to skip. Scoped to the gender
     * block so an unrelated optional field elsewhere on the page cannot fail this.
     */
    const at = KYC.indexOf("select-kyc-gender");
    const block = KYC.slice(Math.max(0, at - 1200), at);
    const rendered = block.replace(/\{\/\*[\s\S]*?\*\/\}/g, " ");
    expect(rendered).not.toMatch(/\(optional\)/i);
  });

  it("still sends the gender to the server", () => {
    // Making the field required is worthless if the value is then dropped.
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
    /*
     * This screen has a second route into the same mutation (the selfie path), and a
     * keyboard submit can reach it too. A disabled button is a hint; the guard in the
     * submit handler is the control.
     */
    const submitIdx = MOBILE_BVN.indexOf("const submitForm");
    const genderIdx = MOBILE_BVN.indexOf("if (!gender)", submitIdx);
    const mutateIdx = MOBILE_BVN.indexOf("tier1.mutate(", submitIdx);
    expect(genderIdx).toBeGreaterThan(submitIdx);
    expect(genderIdx).toBeLessThan(mutateIdx);
  });

  it("no longer offers 'Prefer not to say'", () => {
    /*
     * The placeholder actively invited the customer to skip it. Worse than a neutral
     * one: it framed a field the provider requires as a privacy choice we could honour.
     *
     * Comments stripped first — the note explaining this change quotes the old
     * placeholder verbatim, and a quotation must not read as live code. Same rule as
     * no-vendor-names-in-ui.test.ts.
     */
    const live = MOBILE_BVN.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(live).not.toContain("Prefer not to say");
  });

  it("still sends the gender to the server", () => {
    expect(MOBILE_BVN).toContain("...(gender ? { gender } : {})");
  });
});
