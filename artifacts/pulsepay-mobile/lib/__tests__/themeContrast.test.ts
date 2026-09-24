import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..", "..");

const ALLOWED: Record<string, string> = {
  "components/BalanceCard.tsx:actionTextPrimary":
    "Sits on the balance card's light primary action chip, which is a fixed light surface in both themes.",
};

function lightness(hex: string): number {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "node_modules") continue;
        walk(rel);
      } else if (entry.name.endsWith(".tsx")) {
        out.push(rel);
      }
    }
  };
  walk("app");
  walk("components");
  return out;
}

interface Offender {
  file: string;
  key: string;
  colour: string;
  sample: string;
}

function findUnguardedDarkText(): Offender[] {
  const offenders: Offender[] = [];

  for (const file of sourceFiles()) {
    const src = fs.readFileSync(path.join(ROOT, file), "utf8");

    for (const match of src.matchAll(/^\s{2}(\w+):\s*\{([^}]*)\}/gm)) {
      const [, key, body] = match;
      const colourMatch = body.match(/[^A-Za-z]color:\s*'(#[0-9a-fA-F]{3,8})'/);
      if (!colourMatch) continue;

      const colour = colourMatch[1];
      if (lightness(colour) > 0.6) continue;
      if (ALLOWED[`${file}:${key}`]) continue;

      const uses = src
        .split("\n")
        .filter((line) => line.includes(`.${key}`) && !line.includes("StyleSheet"));
      const unguarded = uses.filter((line) => !/color:/i.test(line));

      if (uses.length > 0 && unguarded.length > 0) {
        offenders.push({ file, key, colour, sample: unguarded[0].trim().slice(0, 90) });
      }
    }
  }

  return offenders;
}

describe("no dark text colour is applied without a theme override", () => {
  it("finds none", () => {
    const offenders = findUnguardedDarkText();
    const report = offenders
      .map((o) => `\n  ${o.file} → styles.${o.key} = ${o.colour}\n      ${o.sample}`)
      .join("");
    expect(
      offenders,
      `Dark text colours with no colour override at the use site. Each is invisible in dark ` +
        `mode. Either read the colour from useColors(), or add it to ALLOWED with a reason:${report}`,
    ).toEqual([]);
  });
});

describe("the settings rows specifically", () => {
  it("InfoRow reads its colours from the theme", () => {
    const src = fs.readFileSync(path.join(ROOT, "app/settings.tsx"), "utf8");
    const component = src.slice(src.indexOf("function InfoRow"));
    const body = component.slice(0, component.indexOf("const infoStyles"));
    expect(body).toMatch(/useColors\(\)/);
    expect(body).toMatch(/color: colors\.foreground/);
    expect(body).toMatch(/color: colors\.mutedForeground/);
    expect(body).toMatch(/borderBottomColor: colors\.border/);
  });

  it("its StyleSheet carries geometry only", () => {
    const src = fs.readFileSync(path.join(ROOT, "app/settings.tsx"), "utf8");
    const block = src.slice(src.indexOf("const infoStyles"));
    expect(block).not.toMatch(/color:\s*'#/);
  });
});

describe("the detector itself works", () => {
  it("treats near-black as dark and near-white as light", () => {
    expect(lightness("#0F172A")).toBeLessThan(0.2);
    expect(lightness("#64748B")).toBeLessThan(0.6);
    expect(lightness("#FFFFFF")).toBeGreaterThan(0.9);
    expect(lightness("#fff")).toBeGreaterThan(0.9);
  });

  it("actually reads a meaningful number of files", () => {
    expect(sourceFiles().length).toBeGreaterThan(30);
  });
});
