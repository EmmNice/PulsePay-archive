import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CSS = readFileSync(join(__dirname, "..", "index.css"), "utf8");
const DARK = CSS.slice(CSS.indexOf(".dark {"), CSS.indexOf("\n}", CSS.indexOf(".dark {")));
const LIGHT = CSS.slice(0, CSS.indexOf(".dark {"));

function hsl(block: string, name: string): [number, number, number] {
  const m = block.match(new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`));
  if (!m) throw new Error(`--${name} not found`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function toHex([h, s, l]: [number, number, number]): string {
  const S = s / 100, L = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = (x: number) => Math.round(x * 255).toString(16).padStart(2, "0");
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`.toUpperCase();
}

describe("the three surfaces the brief names", () => {
  it("background is graphite, never black", () => {
    expect(toHex(hsl(DARK, "background"))).not.toBe("#000000");
    expect(hsl(DARK, "background")[2]).toBeGreaterThanOrEqual(10);
  });

  it("cards are graphite #28252B, within rounding", () => {
    const got = toHex(hsl(DARK, "card"));
    const near = (a: string, b: string) =>
      [1, 3, 5].every((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)) <= 2);
    expect(near(got, "#28252B"), `card resolved to ${got}`).toBe(true);
  });

  it("borders are #3A363D, within rounding", () => {
    const got = toHex(hsl(DARK, "border"));
    const near = (a: string, b: string) =>
      [1, 3, 5].every((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)) <= 2);
    expect(near(got, "#3A363D"), `border resolved to ${got}`).toBe(true);
  });
});

describe("the ramp actually has depth", () => {
  it("steps upward: background < card < raised", () => {
    const bg = hsl(DARK, "background")[2];
    const card = hsl(DARK, "card")[2];
    const raised = hsl(DARK, "raised")[2];
    expect(card).toBeGreaterThan(bg);
    expect(raised).toBeGreaterThan(card);
  });

  it("a card is clearly separated from the page, not a whisker above it", () => {
    // Graphite steps gently (11% to 16%), like the reference app, but never by a whisker.
    expect(hsl(DARK, "card")[2] - hsl(DARK, "background")[2]).toBeGreaterThanOrEqual(5);
  });

  it("a border is visible against the card it encloses", () => {
    expect(hsl(DARK, "border")[2] - hsl(DARK, "card")[2]).toBeGreaterThanOrEqual(3);
  });

  it("the neutrals share one hue, so nothing reads blue-grey against blue-purple", () => {
    const hues = ["card", "border", "raised", "popover", "secondary", "muted", "input"].map(
      (n) => hsl(DARK, n)[0],
    );
    for (const h of hues) expect(h).toBe(hues[0]);
  });
});

describe("light mode is untouched, which is why this is a token change", () => {
  it("light background is not black", () => {
    expect(toHex(hsl(LIGHT, "background"))).not.toBe("#000000");
  });

  it("light cards are light", () => {
    expect(hsl(LIGHT, "card")[2]).toBeGreaterThan(80);
  });
});

describe("the brand accent stays vibrant, per the brief", () => {
  it("primary is still Pulse Coral in dark mode", () => {
    const [h, s] = hsl(DARK, "primary");
    expect(h).toBeGreaterThanOrEqual(5);
    expect(h).toBeLessThanOrEqual(15);
    expect(s).toBeGreaterThanOrEqual(55);
  });
});

describe("the hexes have not leaked back into components", () => {
  it("no component hardcodes the surface colours", () => {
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
