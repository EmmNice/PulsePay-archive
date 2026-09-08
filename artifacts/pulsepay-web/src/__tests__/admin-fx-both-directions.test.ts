/**
 * The admin console can price BOTH FX directions, and can actually save them.
 *
 * ## Two findings this pins
 *
 * 1. Funding and withdrawal shared one rate and one spread, so a rate change made to price
 *    funding correctly silently repriced withdrawal in the opposite direction. They are now
 *    separate settings that inherit the funding pair when unset.
 *
 * 2. The Save button was disabled whenever the setting row did not already exist
 *    (`disabled={… || !saved}`), and the field said "set it in the database or redeploy to seed
 *    it". The SERVER had already been fixed to upsert any whitelisted FX key — its comment even
 *    names the trap: "the optional limits (fx_min_fund_ngn, fx_max_fund_ngn) are deliberately
 *    unseeded … So the admin panel offered fields that could never be saved." The client half was
 *    never done, so those fields stayed unsaveable and told the operator to edit the database.
 *
 * That second one had to be fixed for the first to be usable at all: both withdrawal keys are
 * deliberately unseeded, because an absent row is what "inherit the funding value" means.
 *
 * Source-scanned rather than rendered, matching admin-wiring-audit.test.ts. Admin.tsx is a very
 * large component and the questions here are about wiring, not layout.
 */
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
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ADMIN_CODE = stripComments(ADMIN);

/** The server's whitelist, read from the source of truth rather than restated here. */
const serverFxKeys = (() => {
  const block = FX.match(/export const FX_SETTING_KEYS = \[([\s\S]*?)\] as const;/);
  if (!block) throw new Error("Could not find FX_SETTING_KEYS in cards/fx.ts");
  return [...stripComments(block[1]!).matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
})();

describe("every settable FX rate is reachable from the console", () => {
  it("finds both directions in the server whitelist", () => {
    // Guards the test itself: if these were renamed server-side the assertions below would pass
    // vacuously against a panel that no longer matched anything.
    expect(serverFxKeys).toContain("fx_base_rate");
    expect(serverFxKeys).toContain("fx_markup_rate");
    expect(serverFxKeys).toContain("fx_withdrawal_base_rate");
    expect(serverFxKeys).toContain("fx_withdrawal_markup_rate");
  });

  it("gives every whitelisted fx_ rate and limit an input in the panel", () => {
    /*
     * The parity that matters in both directions: a key the server accepts but the panel omits is
     * a setting nobody can change without SQL, and a key the panel offers but the server does not
     * whitelist 404s on save. `fx_is_active` is excluded because it is a select with its own
     * control (`fx-input-active`) rather than one of the numeric fields.
     */
    const numericFxKeys = serverFxKeys.filter((k) => k.startsWith("fx_") && k !== "fx_is_active");
    expect(numericFxKeys.length).toBeGreaterThanOrEqual(6);
    for (const key of numericFxKeys) {
      expect(ADMIN_CODE, `${key} has no input in Admin.tsx`).toContain(`key: "${key}"`);
    }
  });
});

describe("the panel can save a setting that has no row yet", () => {
  it("does not gate Save on the row already existing", () => {
    /*
     * The exact shape of the defect. Every one of these fields is upserted by
     * `PATCH /api/admin/card-settings/:key` when `isFxSettingKey` recognises it, so the row's
     * existence was never what protected against a typo — the whitelist is.
     */
    expect(ADMIN_CODE).not.toContain("|| !saved");
  });

  it("no longer tells the operator to go and edit the database", () => {
    expect(ADMIN).not.toContain("set it in the database or redeploy to seed it");
  });

  it("still refuses to save an unchanged field", () => {
    // The dirty check is the thing that should disable Save, and it must survive.
    expect(ADMIN_CODE).toMatch(/disabled=\{!dirty \|\| cardSettingMutation\.isPending\}/);
  });
});

describe("the panel's arithmetic agrees with the server's", () => {
  it("deducts the withdrawal spread rather than adding it", () => {
    /*
     * THE SIGN. `quoteUsdToNgn` computes gross at the rate and then DEDUCTS the fee, so what a
     * customer receives per dollar is `rate × (1 − spread)`. Funding is the opposite: the customer
     * pays `rate × (1 + spread)`. Copying the funding formula into the withdrawal preview would
     * make the panel overstate the payout by twice the spread, and nothing on screen would look
     * wrong — which is exactly how a preview stops being worth having.
     */
    expect(ADMIN_CODE).toMatch(/fxWithdrawalEffective\s*=\s*fxWithdrawalBaseNum \* \(1 - fxWithdrawalMarkupNum\)/);
    expect(ADMIN_CODE).toMatch(/fxEffective\s*=\s*fxBaseNum \* \(1 \+ fxMarkupNum\)/);
  });

  it("treats a withdrawal spread of exactly zero as configured, not as unset", () => {
    /*
     * `|| 0` cannot distinguish "unset" from "deliberately zero", and zero is a legitimate setting
     * — it passes the wholesale rate through. Read with the same care as the server's
     * `>= 0` check, or an operator who removes the withdrawal spread silently gets the funding one
     * back.
     */
    expect(ADMIN_CODE).toMatch(/Number\.isFinite\(fxWithdrawalMarkupRaw\) && fxWithdrawalMarkupRaw >= 0/);
    expect(ADMIN_CODE).not.toMatch(/fx_withdrawal_markup_rate"\)\) \|\| 0/);
  });

  it("inherits each key independently, as the server does", () => {
    // Setting only the rate and inheriting the spread is a complete configuration on the server,
    // so the panel must not treat the pair as all-or-nothing when reporting what is in effect.
    expect(ADMIN_CODE).toMatch(/fxWithdrawalBaseNum = fxWithdrawalBaseSet \? fxWithdrawalBaseRaw : fxBaseNum/);
    expect(ADMIN_CODE).toMatch(
      /fxWithdrawalMarkupNum = fxWithdrawalMarkupSet \? fxWithdrawalMarkupRaw : fxMarkupNum/,
    );
  });

  it("says which rate is in effect and whether it was inherited", () => {
    /*
     * A blank withdrawal field does not mean "no rate", and an operator who read it that way would
     * either set a redundant value or believe withdrawals were unpriced.
     */
    expect(ADMIN_CODE).toContain("fxWithdrawalInherited");
    expect(ADMIN).toContain("inherited from funding");
  });
});
