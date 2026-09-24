import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(process.cwd(), "../..");
const ADMIN = fs.readFileSync(
  path.join(REPO, "artifacts/pulsepay-web/src/pages/Admin.tsx"),
  "utf8",
);
const FX = fs.readFileSync(
  path.join(REPO, "artifacts/api-server/src/cards/fx.ts"),
  "utf8",
);

const stripComments = (s: string): string =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^\s*\/\/.*$/gm, " ");

const ADMIN_CODE = stripComments(ADMIN);

const serverFxKeys = (() => {
  const block = FX.match(/export const FX_SETTING_KEYS = \[([\s\S]*?)\] as const;/);
  if (!block) throw new Error("Could not find FX_SETTING_KEYS in cards/fx.ts");
  return [...stripComments(block[1]!).matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
})();

describe("every settable FX rate is reachable from the console", () => {
  it("finds both directions in the server whitelist", () => {
    expect(serverFxKeys).toContain("fx_base_rate");
    expect(serverFxKeys).toContain("fx_markup_rate");
    expect(serverFxKeys).toContain("fx_withdrawal_base_rate");
    expect(serverFxKeys).toContain("fx_withdrawal_markup_rate");
  });

  it("gives every whitelisted fx_ rate and limit an input in the panel", () => {
    const numericFxKeys = serverFxKeys.filter((k) => k.startsWith("fx_") && k !== "fx_is_active");
    expect(numericFxKeys.length).toBeGreaterThanOrEqual(6);
    for (const key of numericFxKeys) {
      expect(ADMIN_CODE, `${key} has no input in Admin.tsx`).toContain(`key: "${key}"`);
    }
  });
});

describe("the panel can save a setting that has no row yet", () => {
  it("does not gate Save on the row already existing", () => {
    expect(ADMIN_CODE).not.toContain("|| !saved");
  });

  it("no longer tells the operator to go and edit the database", () => {
    expect(ADMIN).not.toContain("set it in the database or redeploy to seed it");
  });

  it("still refuses to save an unchanged field", () => {
    expect(ADMIN_CODE).toMatch(/disabled=\{!dirty \|\| cardSettingMutation\.isPending\}/);
  });
});

describe("the panel's arithmetic agrees with the server's", () => {
  it("deducts the withdrawal spread rather than adding it", () => {
    expect(ADMIN_CODE).toMatch(/fxWithdrawalEffective\s*=\s*fxWithdrawalBaseNum \* \(1 - fxWithdrawalMarkupNum\)/);
    expect(ADMIN_CODE).toMatch(/fxEffective\s*=\s*fxBaseNum \* \(1 \+ fxMarkupNum\)/);
  });

  it("treats a withdrawal spread of exactly zero as configured, not as unset", () => {
    expect(ADMIN_CODE).toMatch(/Number\.isFinite\(fxWithdrawalMarkupRaw\) && fxWithdrawalMarkupRaw >= 0/);
    expect(ADMIN_CODE).not.toMatch(/fx_withdrawal_markup_rate"\)\) \|\| 0/);
  });

  it("inherits each key independently, as the server does", () => {
    expect(ADMIN_CODE).toMatch(/fxWithdrawalBaseNum = fxWithdrawalBaseSet \? fxWithdrawalBaseRaw : fxBaseNum/);
    expect(ADMIN_CODE).toMatch(
      /fxWithdrawalMarkupNum = fxWithdrawalMarkupSet \? fxWithdrawalMarkupRaw : fxMarkupNum/,
    );
  });

  it("says which rate is in effect and whether it was inherited", () => {
    expect(ADMIN_CODE).toContain("fxWithdrawalInherited");
    expect(ADMIN).toContain("inherited from funding");
  });
});
