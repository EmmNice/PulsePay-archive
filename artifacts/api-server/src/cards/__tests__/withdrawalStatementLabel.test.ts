import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

const WITHDRAWAL = codeOnly(readFileSync(join(__dirname, "..", "withdrawal.ts"), "utf8"));
const ROUTES = codeOnly(
  readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8"),
);

describe("the withdrawal statement names the customer's card", () => {
  it("does not label the movement with the internal identifier", () => {
    expect(WITHDRAWAL).not.toMatch(/card ···\$\{claimed\.cardId\.slice\(-4\)\}/);
  });

  it("uses the masked card number, digits only", () => {
    expect(WITHDRAWAL).toMatch(/maskedNumber/);
    expect(WITHDRAWAL).toMatch(/replace\(\/\\D\/g, ""\)\.slice\(-4\)/);
    expect(WITHDRAWAL).toMatch(/card ···\$\{cardLabel\}/);
  });

  it("resolves the label in ONE place, so a third statement string cannot regress", () => {
    expect(WITHDRAWAL).toMatch(/async function statementLast4\(/);
    const callSites = WITHDRAWAL.match(/statementLast4\(/g) ?? [];
    expect(callSites.length).toBeGreaterThanOrEqual(3);
  });

  it("still falls back to the internal id rather than printing nothing", () => {
    expect(WITHDRAWAL).toMatch(/return digits \|\| cardId\.slice\(-4\)/);
  });

  it("the reversal reason is labelled the same way", () => {
    expect(WITHDRAWAL).toMatch(/reversed by issuer — card ···\$\{await statementLast4\(claimed\.cardId\)\}/);
  });

  it("agrees with how card FUNDING labels the same card", () => {
    expect(ROUTES).toMatch(/Fund NGN card ···\$\{last4Card\}/);
    expect(ROUTES).toMatch(/Fund USD card ···\$\{last4Card\}/);
  });
});
