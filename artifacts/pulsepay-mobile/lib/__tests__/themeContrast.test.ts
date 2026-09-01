/**
 * A hardcoded DARK text colour with no theme override is always a dark-mode bug.
 *
 * ## The bug this generalises from
 *
 * `app/settings.tsx` had an `InfoRow` component with its own StyleSheet and, unlike every
 * other row on that screen, no `colors.*` override at the use site:
 *
 *     label: { ..., color: '#64748B' }
 *     value: { ..., color: '#0F172A' }
 *
 * `#0F172A` on the dark card's `#191C21` is a contrast ratio of about 1.05:1. In dark mode a
 * customer's KYC tier, their @tag and their referral code were rendered near-black on
 * near-black — present, taking up space, unreadable. On the three Settings rows that tell
 * somebody who they are.
 *
 * ## Why the rule is about lightness, not about hardcoding
 *
 * Nineteen other rules in the app hardcode a text colour and are all correct: they are white
 * on surfaces that are dark in BOTH themes — the card gradient, the balance card, a promo
 * image, a badge on the brand colour. Banning hardcoded colours outright would flag all of
 * them and be turned off within a week.
 *
 * The asymmetry is the point. A near-white text colour is safe unguarded, because the
 * surfaces it is used on do not change. A DARK text colour unguarded is only ever legible in
 * one of the two themes, and there is no dark surface it could be correct on.
 *
 * So: a hardcoded text colour must be light, or it must be overridden at the use site, or it
 * must be listed below with a reason.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..", "..");

/**
 * Rules allowed to hardcode a dark text colour, with why.
 *
 * Deliberately tiny. An entry here is a claim that the surface beneath the text is light in
 * both themes, which is rare and worth naming.
 */
const ALLOWED: Record<string, string> = {
  "components/BalanceCard.tsx:actionTextPrimary":
    "Sits on the balance card's light primary action chip, which is a fixed light surface in both themes.",
};

/** Perceived lightness, 0 (black) to 1 (white). */
function lightness(hex: string): number {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  // Rec. 709 luma. Good enough to separate "white-ish text on a dark surface" from "dark
  // text that can only work on a light one", which is the only distinction needed here.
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
      // Light text is safe unguarded — see the docblock.
      if (lightness(colour) > 0.6) continue;
      if (ALLOWED[`${file}:${key}`]) continue;

      /*
       * A use is guarded when the same JSX line also sets a colour, which is how every
       * correct row on these screens is written: `style={[styles.x, { color: colors.y }]}`.
       */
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
    // The original offender. It renders KYC tier, tag and referral code.
    const src = fs.readFileSync(path.join(ROOT, "app/settings.tsx"), "utf8");
    const component = src.slice(src.indexOf("function InfoRow"));
    const body = component.slice(0, component.indexOf("const infoStyles"));
    expect(body).toMatch(/useColors\(\)/);
    expect(body).toMatch(/color: colors\.foreground/);
    expect(body).toMatch(/color: colors\.mutedForeground/);
    expect(body).toMatch(/borderBottomColor: colors\.border/);
  });

  it("its StyleSheet carries geometry only", () => {
    /*
     * The structural half of the fix. A rule with no colour in it cannot be wrong in one of
     * the two themes, which is what stops this recurring rather than merely repairing it.
     */
    const src = fs.readFileSync(path.join(ROOT, "app/settings.tsx"), "utf8");
    const block = src.slice(src.indexOf("const infoStyles"));
    expect(block).not.toMatch(/color:\s*'#/);
  });
});

describe("the detector itself works", () => {
  /*
   * A scanner that silently matches nothing is worse than no scanner: it reports success for
   * ever. These pin the two halves of the lightness decision.
   */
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
