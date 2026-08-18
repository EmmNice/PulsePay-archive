/**
 * WCAG contrast, computed from the actual token file.
 *
 * WHY THIS IS A TEST AND NOT A DESIGN REVIEW. Contrast is arithmetic, so it can be checked
 * rather than eyeballed — and eyeballing is how a token that looks fine on the designer's
 * monitor ships at 3.1:1. This parses `tokens.css`, resolves the semantic layer down to real
 * hex values through the primitive layer, and asserts every foreground/background pairing the
 * product actually uses clears its WCAG 2.1 threshold in BOTH themes.
 *
 * Thresholds applied:
 *   · 4.5:1 for body text (WCAG 1.4.3 AA)
 *   · 3.0:1 for large/semibold display text and for non-text UI boundaries (1.4.11)
 *
 * If a token changes and a pairing drops below its threshold, this fails with the measured
 * ratio — which is a far more useful bug report than "the muted text looks washed out".
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TOKENS = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "tokens.css"),
  "utf8",
);

/**
 * Pull one CSS block out of the file by its selector.
 *
 * The dark theme is defined twice on purpose — once for the explicit `[data-theme="dark"]`
 * opt-in and once inside a `prefers-color-scheme` block — so this reads the explicit one,
 * which is the canonical copy.
 */
function block(selector: string): string {
  const index = TOKENS.indexOf(selector);
  if (index === -1) throw new Error(`Selector ${selector} not found in tokens.css`);
  const open = TOKENS.indexOf("{", index);
  // Find the matching close brace, allowing for nested blocks.
  let depth = 0;
  for (let i = open; i < TOKENS.length; i += 1) {
    if (TOKENS[i] === "{") depth += 1;
    else if (TOKENS[i] === "}") {
      depth -= 1;
      if (depth === 0) return TOKENS.slice(open + 1, i);
    }
  }
  throw new Error(`Unbalanced braces after ${selector}`);
}

function declarations(css: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    // Last declaration wins, matching the cascade.
    map.set(match[1]!, match[2]!.trim());
  }
  return map;
}

const ROOT = declarations(block(":root"));
const DARK = declarations(block('[data-theme="dark"]'));

/** Resolve a token to a literal colour, following `var(...)` chains. */
function resolve(token: string, theme: Map<string, string>): string {
  let value = theme.get(token) ?? ROOT.get(token);
  if (value === undefined) throw new Error(`Token ${token} is not defined`);

  for (let hops = 0; hops < 10; hops += 1) {
    const varMatch = /^var\((--[a-z0-9-]+)\)$/i.exec(value!.trim());
    if (!varMatch) return value!.trim();
    const next = theme.get(varMatch[1]!) ?? ROOT.get(varMatch[1]!);
    if (next === undefined) throw new Error(`Token ${varMatch[1]} is not defined`);
    value = next;
  }
  throw new Error(`Token ${token} does not resolve to a literal (cyclic var chain)`);
}

type Rgb = readonly [number, number, number];

/** Parse `#rgb`, `#rrggbb`, or `rgb(r g b / a)` — composited over a known backdrop. */
function parseColor(value: string, over: Rgb): Rgb {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const digits = hex[1]!;
    const full =
      digits.length === 3
        ? digits
            .split("")
            .map((d) => d + d)
            .join("")
        : digits;
    return [
      Number.parseInt(full.slice(0, 2), 16),
      Number.parseInt(full.slice(2, 4), 16),
      Number.parseInt(full.slice(4, 6), 16),
    ];
  }

  const rgba = /^rgb\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)\s*)?\)$/i.exec(value);
  if (rgba) {
    const channels: Rgb = [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])];
    const alpha = rgba[4] === undefined ? 1 : Number(rgba[4]);
    if (alpha === 1) return channels;
    /*
     * A translucent token (the dark theme's subtle fills are `rgb(... / 0.14)`) is composited
     * over its actual backdrop before measuring. Measuring the raw colour would report a
     * contrast the user never sees.
     */
    return [
      channels[0] * alpha + over[0] * (1 - alpha),
      channels[1] * alpha + over[1] * (1 - alpha),
      channels[2] * alpha + over[2] * (1 - alpha),
    ];
  }

  throw new Error(`Cannot parse colour "${value}"`);
}

/** Relative luminance, per WCAG 2.1. */
function luminance([r, g, b]: Rgb): number {
  const channel = (raw: number) => {
    const c = raw / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function ratio(foreground: Rgb, background: Rgb): number {
  const a = luminance(foreground);
  const b = luminance(background);
  const [light, dark] = a > b ? [a, b] : [b, a];
  return (light + 0.05) / (dark + 0.05);
}

/** Measure a token pair in one theme, compositing translucency over the surface. */
function measure(fg: string, bg: string, theme: Map<string, string>): number {
  // The page canvas is the ultimate backdrop for any translucent surface token.
  const canvas = parseColor(resolve("--pp-canvas", theme), [255, 255, 255]);
  const background = parseColor(resolve(bg, theme), canvas);
  const foreground = parseColor(resolve(fg, theme), background);
  return ratio(foreground, background);
}

interface Pairing {
  readonly name: string;
  readonly fg: string;
  readonly bg: string;
  /** 4.5 for body text, 3 for large text and non-text boundaries. */
  readonly min: number;
}

/** Every foreground/background pairing the product actually renders. */
const PAIRINGS: readonly Pairing[] = [
  // -- body text on the surfaces it appears on
  { name: "primary text on surface", fg: "--pp-text-primary", bg: "--pp-surface", min: 4.5 },
  { name: "primary text on canvas", fg: "--pp-text-primary", bg: "--pp-canvas", min: 4.5 },
  { name: "primary text on raised", fg: "--pp-text-primary", bg: "--pp-surface-raised", min: 4.5 },
  { name: "secondary text on surface", fg: "--pp-text-secondary", bg: "--pp-surface", min: 4.5 },
  { name: "secondary text on canvas", fg: "--pp-text-secondary", bg: "--pp-canvas", min: 4.5 },
  { name: "muted text on surface", fg: "--pp-text-muted", bg: "--pp-surface", min: 4.5 },
  { name: "muted text on canvas", fg: "--pp-text-muted", bg: "--pp-canvas", min: 4.5 },
  { name: "muted text on sunken", fg: "--pp-text-muted", bg: "--pp-surface-sunken", min: 4.5 },
  { name: "link on surface", fg: "--pp-text-link", bg: "--pp-surface", min: 4.5 },

  // -- buttons
  { name: "primary button label", fg: "--pp-primary-fg", bg: "--pp-primary", min: 4.5 },
  {
    name: "destructive button label",
    fg: "--pp-danger-solid-fg",
    bg: "--pp-danger-solid",
    min: 4.5,
  },

  // -- status badges: subtle fill with its own foreground
  { name: "info badge", fg: "--pp-primary-subtle-fg", bg: "--pp-primary-subtle", min: 4.5 },
  { name: "success badge", fg: "--pp-success-fg", bg: "--pp-success-subtle", min: 4.5 },
  { name: "warning badge", fg: "--pp-warning-fg", bg: "--pp-warning-subtle", min: 4.5 },
  { name: "danger badge", fg: "--pp-danger-fg", bg: "--pp-danger-subtle", min: 4.5 },
  { name: "pending badge", fg: "--pp-pending-fg", bg: "--pp-pending-subtle", min: 4.5 },
  { name: "neutral badge", fg: "--pp-text-secondary", bg: "--pp-surface-sunken", min: 4.5 },

  // -- environment signalling. Load-bearing: confusing sandbox for live is a money error.
  { name: "sandbox badge", fg: "--pp-env-sandbox-fg", bg: "--pp-env-sandbox-bg", min: 4.5 },
  { name: "live badge", fg: "--pp-env-live-fg", bg: "--pp-env-live-bg", min: 4.5 },

  // -- error and notice surfaces
  { name: "error state message", fg: "--pp-danger-fg", bg: "--pp-danger-subtle", min: 4.5 },

  // -- non-text boundaries (1.4.11 → 3:1)
  { name: "focus ring on canvas", fg: "--pp-focus-ring", bg: "--pp-canvas", min: 3 },
  { name: "focus ring on surface", fg: "--pp-focus-ring", bg: "--pp-surface", min: 3 },
  { name: "input border on surface", fg: "--pp-border-strong", bg: "--pp-surface", min: 3 },
];

describe.each([
  ["light", ROOT],
  ["dark", DARK],
] as const)("%s theme contrast", (_theme, tokens) => {
  it.each(PAIRINGS.map((p) => [p.name, p] as const))("%s clears its threshold", (_name, pairing) => {
    const measured = measure(pairing.fg, pairing.bg, tokens);
    // The measured ratio is in the failure message, so a regression says how far it slipped.
    expect(
      measured,
      `${pairing.name}: ${measured.toFixed(2)}:1 (needs ${pairing.min}:1)`,
    ).toBeGreaterThanOrEqual(pairing.min);
  });
});

describe("the token file itself", () => {
  it("defines every semantic token used by a pairing, in both themes", () => {
    // A pairing naming a token that no longer exists would otherwise throw mid-suite with a
    // confusing message; this fails first, and names the token.
    for (const pairing of PAIRINGS) {
      for (const token of [pairing.fg, pairing.bg]) {
        expect(() => resolve(token, ROOT), `${token} (light)`).not.toThrow();
        expect(() => resolve(token, DARK), `${token} (dark)`).not.toThrow();
      }
    }
  });

  it("resolves the dark theme to different surfaces than the light one", () => {
    // Guards against a dark block that exists but silently fails to override anything.
    expect(resolve("--pp-surface", DARK)).not.toBe(resolve("--pp-surface", ROOT));
    expect(resolve("--pp-text-primary", DARK)).not.toBe(resolve("--pp-text-primary", ROOT));
  });
});
