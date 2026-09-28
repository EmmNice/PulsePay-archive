// A money figure on the Vault screen must not be broken across lines, and must not be truncated.
//
// ## The reported defect
//
// Saved, Target and Remaining were laid out as three columns inside one card. That gave each amount
// about a third of the card — roughly 90dp on a normal phone — and "₦500,000.00" does not fit in that
// at a legible size. It wrapped mid-number, so the screen showed "₦500,000.0" with a lone "0"
// underneath, and the Remaining column visually ran into Target.
//
// This is not a cosmetic issue. A figure broken across lines can be misread, and this is the screen
// where somebody decides whether to withdraw their savings.
//
// ## Why the fix is the layout and not the font
//
// Shrinking the font buys a few characters and fails again at ₦1,000,000.00, and every Naira balance
// grows. `adjustsFontSizeToFit` is iOS-only in React Native — the transactions summary relies on it for
// the same problem, so on Android that one silently truncates — which means `numberOfLines={1}` without
// real width available would cut the amount off, and a truncated amount is worse than a wrapped one.
//
// One row per figure gives each the full width of the card. It cannot wrap and cannot truncate at any
// amount the product can produce, and it survives OS font scaling.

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
    // The old shape: `stat: { flex: 1, alignItems: 'center' }` three times, separated by a vertical
    // hairline. Each of those is what made the amount too narrow to render.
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
   * The rendered stats card, from its opening tag to the end of the mapped rows.
   *
   * Bounded at `))}` — the close of the `.map` — rather than by a character count, so the slice cannot
   * quietly grow into the next section and start asserting about someone else's markup.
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
    // One occurrence in source because the three rows are rendered from a `.map`. Safe only because
    // the row gives the value the full width of the card — pinning to one line in the old
    // three-column layout would have truncated the amount on Android instead of wrapping it.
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
    // "₦10,000,000.00 of ₦50,000,000.00" is wider than the line at the largest realistic amounts, and
    // wrapping there is fine — it breaks between the figures, never inside one. What must NOT happen is
    // the text being pinned to one line, which on Android would truncate it.
    const sub = ITEM.slice(ITEM.indexOf("styles.sub"), ITEM.indexOf("styles.sub") + 220);
    expect(sub).not.toContain("numberOfLines={1}");
  });

  it("keeps the percentage from stealing width from the figures", () => {
    expect(ITEM).toMatch(/info:\s*\{[\s\S]{0,60}flex:\s*1/);
  });
});
