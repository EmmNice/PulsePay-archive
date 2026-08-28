/**
 * The Fin mark is never drawn at a size its detail cannot survive.
 *
 * ## The trap this exists to catch
 *
 * `FinMark` decides whether to draw its two ascending bars from the `size` prop, but on the
 * web the mark is sized by a Tailwind class — `h-5 w-5`, `h-3.5 w-3.5` — and CSS wins over
 * the SVG's own width/height. So the prop that governs the DETAIL DECISION and the class
 * that governs the ACTUAL SIZE are two different things, and nothing in the type system
 * connects them.
 *
 * Leave `size` at its default of 24 while rendering at `h-3.5` (14px) and the bars are
 * drawn at 14px: they are ~2 units wide on a 24 grid, so they land on barely one device
 * pixel and read as a smudge rather than as data. That is exactly what DETAIL_MIN_SIZE was
 * introduced to prevent, so it would be a silent regression of the fix.
 *
 * Asserted against the source text because the alternative — rendering each call site and
 * measuring — needs a DOM, a Tailwind build and a layout pass to check a number that is
 * written down two tokens apart in the file.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..", "..");

/** Tailwind size classes, in the units they actually resolve to. */
const CLASS_PX: Record<string, number> = {
  "h-3.5": 14,
  "h-4": 16,
  "h-5": 20,
  "h-6": 24,
  "h-7": 28,
  "h-8": 32,
  "h-9": 36,
  "h-10": 40,
};

interface CallSite {
  file: string;
  tag: string;
  cssPx: number | null;
  sizeProp: number | null;
}

/** Every `<FinMark ... />` in the app, with the two numbers that have to agree. */
function callSites(): CallSite[] {
  const files = [
    "pages/MoneyAI.tsx",
    "features/fin/FinMessage.tsx",
    "components/brand/AssistMark.tsx",
  ];
  const found: CallSite[] = [];
  for (const rel of files) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    for (const m of src.matchAll(/<FinMark\b[^>]*\/>/g)) {
      const tag = m[0];
      const cls = /className="([^"]*)"/.exec(tag)?.[1] ?? "";
      const arbitrary = /h-\[(\d+)px\]/.exec(cls);
      const named = cls.split(/\s+/).find((c) => c in CLASS_PX);
      const cssPx = arbitrary ? Number(arbitrary[1]) : named ? CLASS_PX[named] : null;
      const sizeMatch = /size=\{(\d+)\}/.exec(tag);
      found.push({
        file: rel,
        tag,
        cssPx,
        sizeProp: sizeMatch ? Number(sizeMatch[1]) : null,
      });
    }
  }
  return found;
}

describe("every FinMark call site sizes the mark honestly", () => {
  const sites = callSites();

  it("finds the call sites at all, so this cannot pass by matching nothing", () => {
    expect(sites.length).toBeGreaterThanOrEqual(6);
  });

  it("passes an explicit size wherever the mark is sized by a class", () => {
    for (const s of sites) {
      if (s.cssPx === null) continue;
      expect(
        s.sizeProp,
        `${s.file}: sized by CSS to ${s.cssPx}px but no size prop, so the detail decision ` +
          `is made against the default of 24`,
      ).not.toBeNull();
    }
  });

  it("the size prop matches the rendered size", () => {
    for (const s of sites) {
      if (s.cssPx === null || s.sizeProp === null) continue;
      expect(s.sizeProp, `${s.file}: renders at ${s.cssPx}px but declares ${s.sizeProp}`).toBe(
        s.cssPx,
      );
    }
  });

  it("the tab wrappers hard-code the size the tab bar applies", () => {
    /*
     * The bottom bar renders `<tab.icon className="h-5 w-5" />` and cannot pass anything
     * else, so these two wrappers are the only place the tab size is stated.
     */
    const wrappers = sites.filter((s) => s.file.endsWith("AssistMark.tsx"));
    expect(wrappers).toHaveLength(2);
    for (const w of wrappers) expect(w.sizeProp).toBe(20);
    expect(wrappers.map((w) => /variant="(\w+)"/.exec(w.tag)?.[1]).sort()).toEqual([
      "fill",
      "line",
    ]);
  });
});

describe("the detail threshold is above every small call site", () => {
  it("no call site sits just under the threshold by accident", () => {
    const src = readFileSync(join(ROOT, "components/brand/AssistMark.tsx"), "utf8");
    const threshold = Number(/export const DETAIL_MIN_SIZE = (\d+)/.exec(src)![1]);
    // The header lock-up at 28 is the one place bars are wanted; everything else is smaller.
    const sizes = callSites()
      .map((s) => s.sizeProp)
      .filter((n): n is number => n !== null);
    expect(sizes).toContain(threshold);
    expect(Math.max(...sizes)).toBe(threshold);
  });
});
