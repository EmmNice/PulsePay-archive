import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The admin console's content surface must be legible in both themes.
 *
 * ## The bug this guards against
 *
 * `Admin.tsx` renders its <main> as `bg-admin-content text-admin-content-foreground`,
 * and many card values (the FX rates, pricing figures, recent-user names) carry NO
 * explicit text colour — they inherit it from that <main>.
 *
 * The `--admin-*` chrome tokens were originally declared ONLY in `:root` and `.dark`,
 * both with a DARK content surface (≈8% lightness) and a LIGHT foreground (≈92%).
 * `.admin-theme` — which flips the console to a light card palette (card ≈99%) — never
 * redeclared them. So in light mode the content kept a light inherited text colour while
 * the cards were near-white: every inherited-colour value rendered light-on-white and
 * was invisible. That is what "I can't even see those things" was.
 *
 * The rule that prevents it: inside each admin scope, the content foreground and the
 * card/background must sit on OPPOSITE ends of the lightness range. This test reads the
 * lightness out of the tokens and checks exactly that, so a future edit that drops the
 * override (or copies a dark foreground into the light scope) fails here instead of in
 * production.
 */

const css = readFileSync(join(__dirname, "..", "index.css"), "utf8");

/** Pull one scope's block body, e.g. `.admin-theme {…}` (first match). */
function scopeBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
  const m = css.match(re);
  expect(m, `scope ${selector} not found in index.css`).toBeTruthy();
  return m![1];
}

/** The lightness (third HSL component) of a token within a block, as a number. */
function lightnessOf(block: string, token: string): number {
  const m = block.match(new RegExp(`${token}:\\s*\\d+\\s+\\d+%\\s+(\\d+)%`));
  expect(m, `${token} not declared in scope`).toBeTruthy();
  return Number(m![1]);
}

describe("admin console legibility", () => {
  it("declares the content chrome tokens inside .admin-theme (light), not only in :root", () => {
    const block = scopeBlock(".admin-theme");
    // The exact tokens whose absence caused the washout.
    for (const token of ["--admin-content", "--admin-content-foreground", "--admin-header", "--admin-header-foreground"]) {
      expect(block, `${token} must be redeclared in .admin-theme`).toContain(token);
    }
  });

  it("puts light-mode content text on the dark end and the surface on the light end", () => {
    const block = scopeBlock(".admin-theme");
    const surface = lightnessOf(block, "--admin-content");
    const text = lightnessOf(block, "--admin-content-foreground");
    // A near-white surface with light text is the invisible case. Demand real contrast.
    expect(surface, "light content surface should be light").toBeGreaterThan(80);
    expect(text, "light content text should be dark").toBeLessThan(30);
    expect(surface - text, "insufficient light-mode content contrast").toBeGreaterThan(50);
  });

  it("keeps the dark admin scope dark-surface / light-text", () => {
    const block = scopeBlock(".dark .admin-theme");
    const surface = lightnessOf(block, "--admin-content");
    const text = lightnessOf(block, "--admin-content-foreground");
    expect(surface, "dark content surface should be dark").toBeLessThan(20);
    expect(text, "dark content text should be light").toBeGreaterThan(80);
  });

  it("matches the content foreground to the general foreground in each scope", () => {
    // The inherited-colour bug is exactly a divergence between --foreground (used by
    // text-foreground) and --admin-content-foreground (inherited by everything else).
    for (const selector of [".admin-theme", ".dark .admin-theme"]) {
      const block = scopeBlock(selector);
      expect(
        Math.abs(lightnessOf(block, "--admin-content-foreground") - lightnessOf(block, "--foreground")),
        `${selector}: admin content text diverges from --foreground`,
      ).toBeLessThanOrEqual(5);
    }
  });
});
