import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { EMAIL_BRAND } from "../../email.js";

const SRC = join(import.meta.dirname, "../..");

const RETIRED_COLOURS = [
  "#0052FF",
  "#4F46E5",
  "#7C3AED",
  "#818CF8",
  "#6366F1",
  "#EEF2FF",
  "#F5F3FF",
  "#DDD6FE",
  "#C7D2FE",
];

const PROSE_ONLY = ["email.ts", "email/__tests__/brand-consistency.test.ts"];

function tsFiles(dir = SRC, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      tsFiles(full, acc);
      continue;
    }
    if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) acc.push(full);
  }
  return acc;
}

function styledOccurrences(source: string, colour: string): number {
  const hex = colour.replace("#", "");
  const used = new RegExp(`[:,(]\\s*#${hex}\\b`, "gi");
  return (source.match(used) ?? []).length;
}

describe("retired brand colours are gone", () => {
  const files = tsFiles();

  it("scans a plausible number of files, so a broken walk cannot pass vacuously", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  for (const colour of RETIRED_COLOURS) {
    it(`nothing paints with ${colour}`, () => {
      const offenders: string[] = [];
      for (const file of files) {
        const rel = relative(SRC, file);
        if (PROSE_ONLY.includes(rel)) continue;
        const count = styledOccurrences(readFileSync(file, "utf8"), colour);
        if (count > 0) offenders.push(`${rel} (${count}×)`);
      }
      expect(
        offenders,
        `${colour} belongs to a brand identity the product has abandoned. Use EMAIL_BRAND ` +
          `from src/email.ts instead:\n${offenders.map((o) => `  · ${o}`).join("\n")}`,
      ).toEqual([]);
    });
  }
});

describe("the palette is importable", () => {
  it("exports the brand so no module has to write its own hexes", () => {
    expect(EMAIL_BRAND.coral).toBe("#D86552");
    expect(EMAIL_BRAND.coralInk).toBeTruthy();
    expect(EMAIL_BRAND.ink).toBeTruthy();
    expect(EMAIL_BRAND.surface).toBeTruthy();
    expect(EMAIL_BRAND.line).toBeTruthy();
  });

  it("keeps the coral in step with the web app's --primary", () => {
    const css = readFileSync(
      join(SRC, "../../pulsepay-web/src/index.css"),
      "utf8",
    );
    expect(css.toLowerCase()).toContain(EMAIL_BRAND.coral.toLowerCase());
  });
});

describe("no customer-facing email is sent unbranded", () => {
  it("routes ad-hoc notices through the brand shell", () => {
    const routes = readFileSync(join(SRC, "routes/routes.ts"), "utf8");
    const helper = routes.slice(
      routes.indexOf("async function emailUser("),
      routes.indexOf("async function emailUser(") + 2600,
    );
    expect(helper).toContain("brandedNoticeEmailHtml");
    expect(helper.indexOf("brandedNoticeEmailHtml")).toBeLessThan(helper.indexOf("sendEmail("));
  });
});
