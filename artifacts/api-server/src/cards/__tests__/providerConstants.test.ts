/**
 * A provider fact must never become an admin setting.
 *
 * ## The distinction, and why it needs a test rather than a comment
 *
 * PulsePay deliberately makes commercial decisions operator-editable — fees, spreads, ceilings,
 * decline thresholds — through `card_settings`, `bank_controls`, `risk/thresholds.ts` and the tier
 * limits. That machinery is good, and the pressure to reach for it is constant: "make the withdrawal
 * minimum configurable" is a completely reasonable-sounding request.
 *
 * It is also the wrong thing to do, and the reason is not obvious from the source. A policy value has
 * a RANGE of defensible settings. A provider fact has ONE correct value, because it describes what an
 * external system will accept:
 *
 *   set below $1  every withdrawal between the configured floor and $1 reaches Swerv and is refused.
 *                 The customer is told their withdrawal failed for a reason nobody can find in our
 *                 code, because our configuration says exactly what the operator set.
 *   set above $1  PulsePay refuses withdrawals the issuer would have honoured.
 *
 * Both look like configuration working correctly. Neither is a decision an operator is in a position
 * to make, so the value is held in code with its evidence — and this file is what stops the next
 * person from helpfully wiring it into the admin panel.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { CARD_PROVIDER_CONSTANTS, CARD_WITHDRAWAL_MINIMUM_USD } = await import(
  "../providerConstants.js"
);
const { FX_SETTING_KEYS, isFxSettingKey } = await import("../fx.js");

const SRC = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

describe("the value itself", () => {
  it("is Swerv's documented floor of one dollar", () => {
    // Evidence in providerConstants.ts: two $0.50 attempts refused with
    // "withdrawFromVirtualCard: minimum withdrawal amount is 1 USD".
    expect(CARD_WITHDRAWAL_MINIMUM_USD).toBe(1);
  });

  it("is registered, so this suite covers every provider constant automatically", () => {
    /*
     * The registry exists so the rules below iterate rather than naming one constant. A test that
     * has to be told about each new value is a test that silently stops covering the newest one —
     * and the newest one is exactly the sort that gets added without ceremony.
     */
    expect(Object.keys(CARD_PROVIDER_CONSTANTS)).toContain("CARD_WITHDRAWAL_MINIMUM_USD");
    expect(Object.keys(CARD_PROVIDER_CONSTANTS).length).toBeGreaterThan(0);
  });
});

describe("no provider constant is admin-editable", () => {
  /** Every naming form the settings mechanisms use, derived from the constant's own name. */
  const settingKeyForms = (constantName: string): string[] => {
    const snake = constantName.toLowerCase();
    return [snake, `card_${snake}`, snake.replace(/^card_/, "")];
  };

  it.each(Object.keys(CARD_PROVIDER_CONSTANTS))(
    "%s is not a card_settings key",
    (name) => {
      for (const form of settingKeyForms(name)) {
        expect(FX_SETTING_KEYS as readonly string[]).not.toContain(form);
        expect(isFxSettingKey(form)).toBe(false);
      }
    },
  );

  it("does not appear as an editable field in the admin console", () => {
    /*
     * The console half of the rule. `PATCH /api/admin/card-settings/:key` upserts anything
     * `isFxSettingKey` recognises, so the server check above is the real gate — but a field
     * rendered in the panel would 404 on save and read as a broken screen, and somebody would
     * "fix" it by adding the key.
     */
    const admin = stripComments(
      readFileSync(
        join(SRC, "..", "..", "pulsepay-web", "src", "pages", "Admin.tsx"),
        "utf8",
      ),
    );
    for (const name of Object.keys(CARD_PROVIDER_CONSTANTS)) {
      for (const form of settingKeyForms(name)) {
        expect(admin, `${form} must not be an admin field`).not.toContain(`key: "${form}"`);
      }
    }
  });

  it("is not read from the environment either", () => {
    /*
     * An env var is configuration with fewer guardrails, not more: no validation, no audit entry,
     * and no record of who changed it. If the floor were overridable that way, the same two failure
     * modes would arrive with less evidence attached.
     */
    const source = stripComments(read("cards/providerConstants.ts"));
    expect(source).not.toContain("process.env");
  });
});

describe("the constant has exactly one definition", () => {
  it("is not also declared locally inside registerRoutes", () => {
    /*
     * Where it started: a local `const CARD_WITHDRAWAL_MINIMUM_USD = 1` inside `registerRoutes`,
     * invisible to anything outside that function. A second declaration is how the preview and the
     * withdrawal route end up quoting different minimums — which is the failure the original
     * docblock said the named constant existed to prevent.
     */
    const routes = stripComments(read("routes/routes.ts"));
    expect(routes).not.toMatch(/const CARD_WITHDRAWAL_MINIMUM_USD\s*=/);
    expect(routes).toContain('from "../cards/providerConstants.js"');
  });

  it("is still what the withdrawal routes enforce", () => {
    // Guards against the import being added while the routes quietly kept a literal.
    const routes = stripComments(read("routes/routes.ts"));
    expect([...routes.matchAll(/CARD_WITHDRAWAL_MINIMUM_USD/g)].length).toBeGreaterThanOrEqual(4);
  });
});
