// Money figures on the Vault screen must not wrap or truncate. Each figure gets its own full-width
// row, because three columns are too narrow for amounts like ₦500,000.00, and `adjustsFontSizeToFit`
// is iOS-only, so `numberOfLines={1}` on a narrow column would truncate on Android.

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const MOBILE = path.resolve(__dirname, "../..");

const SCREEN = fs.readFileSync(path.join(MOBILE, "app", "vault-detail.tsx"), "utf8");

/** The `StyleSheet.create` block, so assertions are about styles and not about prose. */
const STYLES = SCREEN.slice(SCREEN.indexOf("StyleSheet.create("));

function styleBlock(name: string): string {
  const at = STYLES.indexOf(`${name}: {`);
  expect(at, `${name} should exist in the stylesheet`).toBeGreaterThan(-1);
  return STYLES.slice(at, STYLES.indexOf("}", at));
}

describe("the figures are stacked, not squeezed into columns", () => {
  it("lays each figure out as its own row", () => {
    const row = styleBlock("statRow");
    expect(row).toContain("flexDirection: 'row'");
    expect(row).toContain("justifyContent: 'space-between'");
  });

  it("no longer divides the card into three columns", () => {
    // Three `flex: 1` columns with hairline dividers left each amount too narrow.
    expect(STYLES).not.toMatch(/\bstat:\s*\{[^}]*flex:\s*1/);
    expect(STYLES).not.toMatch(/\bdivider:\s*\{[^}]*width:\s*StyleSheet\.hairlineWidth/);
    expect(SCREEN).not.toContain("styles.divider");
  });

  it("lets a long amount take space from its label rather than overflow", () => {
    const value = styleBlock("statValue");
    expect(value).toContain("flexShrink: 1");
    expect(value).toContain("textAlign: 'right'");
  });
});

describe("the amounts themselves", () => {
  /**
   * The rendered stats card, bounded at `))}` (the close of the `.map`) so the slice cannot grow
   * into the next section.
   */
  const card = (() => {
    const at = SCREEN.indexOf("styles.statsCard");
    expect(at, "the stats card should exist").toBeGreaterThan(-1);
    const end = SCREEN.indexOf("))}", at);
    expect(end, "the mapped rows should close").toBeGreaterThan(at);
    // Comments stripped, so counting a prop cannot accidentally count a comment that mentions it.
    return SCREEN.slice(at, end).replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  })();

  it("still shows saved, target and remaining", () => {
    expect(card).toContain("'Saved'");
    expect(card).toContain("'Target'");
    expect(card).toContain("'Remaining'");
  });

  it("keeps remaining on the accent colour, as it was", () => {
    expect(card).toMatch(/label:\s*'Remaining'[\s\S]{0,160}tint:\s*colors\.primary/);
  });

  it("holds each figure to a single line", () => {
    // One occurrence because the rows come from a `.map`. Safe only because each row is full width.
    expect((card.match(/numberOfLines=\{1\}/g) ?? []).length).toBe(1);
    expect(card).toContain("adjustsFontSizeToFit");
  });

  it("computes remaining without ever going negative", () => {
    // An overfunded vault must read "₦0.00 to go", not a negative amount.
    expect(card).toContain("Math.max(0, vault.target - vault.balance)");
  });

  it("formats every figure through the shared money formatter", () => {
    const formatted = card.match(/formatNaira\(/g) ?? [];
    expect(formatted.length).toBe(3);
  });
});

describe("the shared vault card cannot break a figure either", () => {
  const ITEM = fs.readFileSync(path.join(MOBILE, "components", "VaultItem.tsx"), "utf8");

  it("gives the balance-of-target line room to wrap at the space between the two figures", () => {
    // Large amounts may wrap between the two figures, which is fine. Pinning to one line would
    // truncate on Android.
    const sub = ITEM.slice(ITEM.indexOf("styles.sub"), ITEM.indexOf("styles.sub") + 220);
    expect(sub).not.toContain("numberOfLines={1}");
  });

  it("keeps the percentage from stealing width from the figures", () => {
    expect(ITEM).toMatch(/info:\s*\{[\s\S]{0,60}flex:\s*1/);
  });
});
