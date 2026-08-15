/**
 * Design-token contracts for the PulsePay brand.
 *
 * Parses `src/index.css` and asserts the invariants that a colour change is most
 * likely to break silently. Every failure below has actually happened in this
 * codebase:
 *
 *   - The brand colour was used as a button fill behind white text at 3.56:1,
 *     failing WCAG AA on every primary CTA in a banking app.
 *   - A theme scope redefined `--primary` without redefining the derived tokens,
 *     so components using them resolved an undefined variable.
 *   - Surfaces were tinted at hue 10–12 while the brand sat at hue 7, so a coral
 *     control looked subtly wrong against its own card.
 *   - The logo mark carried hardcoded blue while the product was coral.
 *
 * These are cheap, browser-free assertions on the stylesheet itself, which is the
 * only place these values exist.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const CSS = fs.readFileSync(path.join(__dirname, "..", "index.css"), "utf8");

/** Extract a scope's body, e.g. `:root { ... }`. */
function scope(selector: string): string {
  const i = CSS.indexOf(selector + " {");
  if (i === -1) throw new Error(`scope ${selector} not found`);
  const start = CSS.indexOf("{", i);
  let depth = 0;
  for (let j = start; j < CSS.length; j++) {
    if (CSS[j] === "{") depth++;
    else if (CSS[j] === "}") {
      depth--;
      if (depth === 0) return CSS.slice(start + 1, j);
    }
  }
  throw new Error(`unterminated scope ${selector}`);
}

/** Read a bare HSL triplet token (`--primary: 9 63% 58%`) as [h,s,l]. */
function hsl(body: string, name: string): [number, number, number] {
  const m = body.match(new RegExp(`--${name}:\\s*(?:hsl\\()?\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`));
  if (!m) throw new Error(`token --${name} not found`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function toRgb([h, s, l]: [number, number, number]): [number, number, number] {
  const S = s / 100, L = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255)) as [number, number, number];
}

function luminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE: [number, number, number] = [255, 255, 255];
const AA_NORMAL = 4.5;
const AA_LARGE = 3;

const ROOT = scope(":root");
const DARK = scope(".dark");

describe("the brand colour is the requested coral", () => {
  it("--primary is #D86552, within rounding", () => {
    const rgb = toRgb(hsl(ROOT, "primary"));
    // #D86552 = 216,101,82. HSL is stored at integer precision, so allow ±2.
    expect(Math.abs(rgb[0] - 216)).toBeLessThanOrEqual(2);
    expect(Math.abs(rgb[1] - 101)).toBeLessThanOrEqual(2);
    expect(Math.abs(rgb[2] - 82)).toBeLessThanOrEqual(2);
  });

  it("is the SAME colour in dark mode — the brand is not a per-theme decision", () => {
    expect(hsl(DARK, "primary")).toEqual(hsl(ROOT, "primary"));
  });

  it("--ring mirrors --primary, so focus rings are the brand", () => {
    expect(hsl(ROOT, "ring")).toEqual(hsl(ROOT, "primary"));
    expect(hsl(DARK, "ring")).toEqual(hsl(DARK, "primary"));
  });
});

describe("anything carrying white text meets WCAG AA", () => {
  /*
   * The reason --primary-fill exists. White on the brand coral is 3.56:1, so the
   * brand colour is the identity and a deeper step is the fill behind a label.
   */
  it("white on --primary-fill passes AA for normal text", () => {
    const ratio = contrast(toRgb(hsl(ROOT, "primary-fill")), WHITE);
    expect(ratio, `white on --primary-fill is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it("white stays legible through hover and active", () => {
    for (const t of ["primary-hover", "primary-active"]) {
      const ratio = contrast(toRgb(hsl(ROOT, t)), WHITE);
      expect(ratio, `white on --${t} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA_NORMAL);
    }
  });

  it("documents that the brand colour itself would NOT pass — hence the split", () => {
    // If this ever starts passing, --primary-fill can be collapsed into --primary
    // and the extra token deleted. Until then it is load-bearing.
    const ratio = contrast(toRgb(hsl(ROOT, "primary")), WHITE);
    expect(ratio).toBeLessThan(AA_NORMAL);
    expect(ratio).toBeGreaterThanOrEqual(AA_LARGE); // still fine for the logo wordmark
  });
});

describe("body text is legible on every surface", () => {
  it.each(["background", "card", "raised", "popover", "muted", "secondary"])(
    "--foreground on --%s passes AA",
    (surface) => {
      const ratio = contrast(toRgb(hsl(ROOT, surface)), toRgb(hsl(ROOT, "foreground")));
      expect(ratio, `ink on --${surface} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA_NORMAL);
    },
  );

  it("--muted-foreground is still readable on a card", () => {
    const ratio = contrast(toRgb(hsl(ROOT, "card")), toRgb(hsl(ROOT, "muted-foreground")));
    expect(ratio, `muted ink on card is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it("dark mode too", () => {
    for (const surface of ["background", "card", "raised"]) {
      const ratio = contrast(toRgb(hsl(DARK, surface)), toRgb(hsl(DARK, "foreground")));
      expect(ratio, `dark ink on --${surface} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA_NORMAL);
    }
  });
});

describe("every scope that redefines --primary redefines what derives from it", () => {
  /*
   * `.admin-theme` deliberately overrides the brand to indigo. When it did so
   * without declaring --primary-fill, `bg-primary-fill` resolved to an undefined
   * variable and every admin button lost its background.
   */
  const DERIVED = ["primary-fill", "primary-hover", "primary-active", "primary-surface", "primary-mark-light", "primary-mark-deep"];
  it.each([":root", ".dark", ".admin-theme", ".dark .admin-theme"])(
    "%s declares the full primary ramp",
    (sel) => {
      const body = scope(sel);
      expect(body).toMatch(/--primary:/);
      for (const t of DERIVED) {
        expect(body, `${sel} is missing --${t}`).toMatch(new RegExp(`--${t}:`));
      }
    },
  );
});

describe("the warm surfaces share the brand hue", () => {
  it("neutrals are tinted with the brand hue, not a nearby one", () => {
    // They previously sat at hues 10–12 while the brand was at 7. Invisible in
    // isolation, visibly wrong side by side.
    const brandHue = hsl(ROOT, "primary")[0];
    for (const t of ["background", "card", "raised", "secondary", "accent", "muted", "border", "input"]) {
      const hue = hsl(ROOT, t)[0];
      expect(Math.abs(hue - brandHue), `--${t} hue ${hue} vs brand ${brandHue}`).toBeLessThanOrEqual(2);
    }
  });
});

describe("no old brand colour survives in the stylesheet", () => {
  it("contains no blue-family brand hex", () => {
    const code = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const dead of ["#0052FF", "#2E82FF", "#0B3AC4", "#2563EB", "#3b82f6"]) {
      expect(code.toUpperCase()).not.toContain(dead.toUpperCase());
    }
  });

  it("the hero surface derives from the token instead of hardcoding coral", () => {
    // It carried raw HSL at four different hues, so a brand change could not
    // reach the one surface most likely to appear in a screenshot.
    //
    // Anchored on the RULE, not the first mention: the docblock above it names
    // `.hero-balance` too, and matching that made this assertion read the comment
    // rather than the declarations.
    const hero = scope(".hero-balance");
    expect(hero).toMatch(/var\(--primary/);
    // No bare HSL triple left anywhere in the declarations.
    expect(hero).not.toMatch(/hsl\(\s*\d+(\.\d+)?\s+\d+(\.\d+)?%\s+\d+(\.\d+)?%/);
  });
});
