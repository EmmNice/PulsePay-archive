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
    expect(CARD_WITHDRAWAL_MINIMUM_USD).toBe(1);
  });

  it("is registered, so this suite covers every provider constant automatically", () => {
    expect(Object.keys(CARD_PROVIDER_CONSTANTS)).toContain("CARD_WITHDRAWAL_MINIMUM_USD");
    expect(Object.keys(CARD_PROVIDER_CONSTANTS).length).toBeGreaterThan(0);
  });
});

describe("no provider constant is admin-editable", () => {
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
    const source = stripComments(read("cards/providerConstants.ts"));
    expect(source).not.toContain("process.env");
  });
});

describe("the constant has exactly one definition", () => {
  it("is not also declared locally inside registerRoutes", () => {
    const routes = stripComments(read("routes/routes.ts"));
    expect(routes).not.toMatch(/const CARD_WITHDRAWAL_MINIMUM_USD\s*=/);
    expect(routes).toContain('from "../cards/providerConstants.js"');
  });

  it("is still what the withdrawal routes enforce", () => {
    const routes = stripComments(read("routes/routes.ts"));
    expect([...routes.matchAll(/CARD_WITHDRAWAL_MINIMUM_USD/g)].length).toBeGreaterThanOrEqual(4);
  });
});
