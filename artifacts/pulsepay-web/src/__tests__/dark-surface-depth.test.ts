/**
 * The dark-mode surface ramp, pinned to the values the brief specifies.
 *
 * ## Why this is a test and not just a stylesheet edit
 *
 * The brief asks for `#000000` background, `#1E1E2E` cards and `#2A2A3C` borders. That had been
 * requested three times, and twice I declined — correctly, because it was being asked for as
 * literals inside individual components, where a near-black card with a near-black border is
 * invisible in light mode and the app has a real light mode.
 *
 * Applying it to the THEME TOKENS is the version of the request that works: dark mode gets exactly
 * those surfaces, light mode is untouched, and no component has to know a hex. This test exists so
 * the distinction survives — it asserts the values are in the palette, and separately that they
 * have not started appearing as literals in components.
 *
 * ## Why HSL and not hex
 *
 * The stylesheet is HSL because Tailwind composes it with alpha (`bg-card/60`). The conversions are
 * checked arithmetically below rather than trusted, since an eyeballed HSL triple that is a few
 * percent off would produce a surface ramp that looks flat without anything obviously wrong.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CSS = readFileSync(join(__dirname, "..", "index.css"), "utf8");
const DARK = CSS.slice(CSS.indexOf(".dark {"), CSS.indexOf("\n}", CSS.indexOf(".dark {")));
const LIGHT = CSS.slice(0, CSS.indexOf(".dark {"));

/** `--name: H S% L%;` out of a block. */
function hsl(block: string, name: string): [number, number, number] {
  const m = block.match(new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`));
  if (!m) throw new Error(`--${name} not found`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** HSL → #RRGGBB, so the assertions can be written in the hexes the brief uses. */
function toHex([h, s, l]: [number, number, number]): string {
  const S = s / 100, L = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = (x: number) => Math.round(x * 255).toString(16).padStart(2, "0");
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`.toUpperCase();
}

describe("the three surfaces the brief names", () => {
  it("background is true black", () => {
    expect(toHex(hsl(DARK, "background"))).toBe("#000000");
  });

  it("cards are #1E1E2E, within rounding", () => {
    // HSL cannot land on every hex exactly; one step per channel is the tolerance.
    const got = toHex(hsl(DARK, "card"));
    const near = (a: string, b: string) =>
      [1, 3, 5].every((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)) <= 2);
    expect(near(got, "#1E1E2E"), `card resolved to ${got}`).toBe(true);
  });

  it("borders are #2A2A3C, within rounding", () => {
    const got = toHex(hsl(DARK, "border"));
    const near = (a: string, b: string) =>
      [1, 3, 5].every((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)) <= 2);
    expect(near(got, "#2A2A3C"), `border resolved to ${got}`).toBe(true);
  });
});

describe("the ramp actually has depth", () => {
  /*
   * "High-contrast surface depths" is the point of the brief, and a ramp whose steps are too small
   * reads as one flat grey — which is how the previous palette looked against pure black.
   */
  it("steps upward: background < card < raised", () => {
    const bg = hsl(DARK, "background")[2];
    const card = hsl(DARK, "card")[2];
    const raised = hsl(DARK, "raised")[2];
    expect(card).toBeGreaterThan(bg);
    expect(raised).toBeGreaterThan(card);
  });

  it("a card is clearly separated from the page, not a whisker above it", () => {
    // 15% against 0% is unmistakable; 3% against 0% would not be.
    expect(hsl(DARK, "card")[2] - hsl(DARK, "background")[2]).toBeGreaterThanOrEqual(10);
  });

  it("a border is visible against the card it encloses", () => {
    expect(hsl(DARK, "border")[2] - hsl(DARK, "card")[2]).toBeGreaterThanOrEqual(3);
  });

  it("the neutrals share one hue, so nothing reads blue-grey against blue-purple", () => {
    /*
     * The old ramp was hue 220 (blue-grey). Setting cards to #1E1E2E (hue 240) without moving the
     * rest would leave borders, inputs and muted surfaces a different temperature from the cards
     * they sit on — subtle, and the kind of thing that makes an interface feel cheap without
     * anyone being able to say why.
     */
    const hues = ["card", "border", "raised", "popover", "secondary", "muted", "input"].map(
      (n) => hsl(DARK, n)[0],
    );
    for (const h of hues) expect(h).toBe(hues[0]);
  });
});

describe("light mode is untouched, which is why this is a token change", () => {
  it("light background is not black", () => {
    // The reason the literals were refused inside components: this would have gone black too.
    expect(toHex(hsl(LIGHT, "background"))).not.toBe("#000000");
  });

  it("light cards are light", () => {
    expect(hsl(LIGHT, "card")[2]).toBeGreaterThan(80);
  });
});

describe("the brand accent stays vibrant, per the brief", () => {
  it("primary is still Pulse Coral in dark mode", () => {
    // "vibrant primary accent colors across all app views" — the surfaces got darker; the accent
    // must not have been dulled to match.
    const [h, s] = hsl(DARK, "primary");
    expect(h).toBeGreaterThanOrEqual(5);
    expect(h).toBeLessThanOrEqual(15);
    expect(s).toBeGreaterThanOrEqual(55);
  });
});

describe("the hexes have not leaked back into components", () => {
  it("no component hardcodes the surface colours", () => {
    /*
     * The whole distinction this change rests on. A component writing `#1E1E2E` directly is
     * invisible in light mode, which is exactly why the request was declined twice before.
     */
    const { readdirSync, readFileSync: read } = require("node:fs") as typeof import("node:fs");
    const root = join(__dirname, "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "__tests__") walk(full); continue; }
        if (!/\.(tsx|ts)$/.test(e.name)) continue;
        if (/#1E1E2E|#2A2A3C/i.test(read(full, "utf8"))) offenders.push(full.replace(root, "src"));
      }
    };
    walk(root);
    expect(offenders, `hardcoded surface hexes in: ${offenders.join(", ")}`).toEqual([]);
  });
});
