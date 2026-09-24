import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(__dirname, "..", "index.css"), "utf8");

function scopeBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
  const m = css.match(re);
  expect(m, `scope ${selector} not found in index.css`).toBeTruthy();
  return m![1];
}

function lightnessOf(block: string, token: string): number {
  const m = block.match(new RegExp(`${token}:\\s*\\d+\\s+\\d+%\\s+(\\d+)%`));
  expect(m, `${token} not declared in scope`).toBeTruthy();
  return Number(m![1]);
}

describe("admin console legibility", () => {
  it("declares the content chrome tokens inside .admin-theme (light), not only in :root", () => {
    const block = scopeBlock(".admin-theme");
    for (const token of ["--admin-content", "--admin-content-foreground", "--admin-header", "--admin-header-foreground"]) {
      expect(block, `${token} must be redeclared in .admin-theme`).toContain(token);
    }
  });

  it("puts light-mode content text on the dark end and the surface on the light end", () => {
    const block = scopeBlock(".admin-theme");
    const surface = lightnessOf(block, "--admin-content");
    const text = lightnessOf(block, "--admin-content-foreground");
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
    for (const selector of [".admin-theme", ".dark .admin-theme"]) {
      const block = scopeBlock(selector);
      expect(
        Math.abs(lightnessOf(block, "--admin-content-foreground") - lightnessOf(block, "--foreground")),
        `${selector}: admin content text diverges from --foreground`,
      ).toBeLessThanOrEqual(5);
    }
  });
});
