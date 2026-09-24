import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const CSS = fs.readFileSync(path.join(__dirname, "..", "index.css"), "utf8");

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
    const ratio = contrast(toRgb(hsl(ROOT, "primary")), WHITE);
    expect(ratio).toBeLessThan(AA_NORMAL);
    expect(ratio).toBeGreaterThanOrEqual(AA_LARGE);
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
    const hero = scope(".hero-balance");
    expect(hero).toMatch(/var\(--primary/);
    expect(hero).not.toMatch(/hsl\(\s*\d+(\.\d+)?\s+\d+(\.\d+)?%\s+\d+(\.\d+)?%/);
  });
});
