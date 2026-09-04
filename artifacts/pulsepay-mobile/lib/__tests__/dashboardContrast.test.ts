/**
 * The dashboard's icon containers and CTAs must stay legible.
 *
 * ## The report
 *
 * "Replace the dark red-on-grey icon containers. The current dark-on-dark contrast makes
 * the icons look muddy."
 *
 * ## What was actually wrong
 *
 * The quick-action tiles rendered a `colors.primary` glyph on a
 * `backgroundColor: ${colors.primary}18` ground — the SAME hue at 9% alpha. On the dark
 * theme that resolves to a near-black maroon over `#0F1115`, so a coral icon sat on a
 * ground that was a darker version of itself. There was no figure/ground separation to
 * see the shape by, which is what "muddy" means. It was not a saturation problem and
 * turning the alpha up would not have fixed it — the fix is a NEUTRAL ground.
 *
 * ## Why a source test
 *
 * There are no component tests in this package: React Native's Flow-typed source defeats
 * the Vitest transform, which is the same reason `workletSafety.test.ts` is a source
 * scanner. A contrast regression here is invisible to types and to every other gate, and
 * the specific mistake — tinting a surface with the alpha of the colour drawn on top of
 * it — is easy to reintroduce because it looks reasonable in the diff.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');

/** Strip comments, so a hex quoted in an explanation is not read as code. */
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const HOME = code('app/(tabs)/index.tsx');
const BALANCE = code('components/BalanceCard.tsx');

describe('quick-action icons sit on a neutral ground, not a tint of themselves', () => {
  it('does not tint the icon surface with the icon colour', () => {
    /*
     * The exact defect. `${colors.primary}18` as a background under a `colors.primary`
     * glyph is hue-on-hue; any alpha of `primary` used as the icon container's ground is
     * the same mistake at a different opacity.
     */
    expect(HOME).not.toMatch(/backgroundColor:\s*`\$\{colors\.primary\}[0-9A-Fa-f]{2}`/);
  });

  it('uses a surface token for the icon card', () => {
    expect(HOME).toMatch(/styles\.actionIcon,[\s\S]{0,120}backgroundColor:\s*colors\.card/);
  });

  it('gives the icon card an edge, so it reads as a card on either theme', () => {
    // On dark, card (#191C21) over background (#0F1115) is a six-point step; without a
    // border the "card" is invisible and only the glyph is left.
    expect(HOME).toMatch(/actionIcon:\s*\{[\s\S]*?borderWidth:/);
  });

  it('keeps the glyph at full brand strength', () => {
    expect(HOME).toMatch(/color=\{colors\.primary\}/);
  });
});

describe('the label metrics the measured guard depends on are untouched', () => {
  /*
   * `quickActionLabels.test.ts` computes advance widths from the shipped TTF against a
   * 25%-wide tile with ZERO inner padding. These three are its inputs. Restating them
   * here means a future contrast or spacing change that quietly breaks the measurement
   * fails with a message about why, rather than as an arithmetic assertion elsewhere.
   */
  it('the tile is still a quarter of the row', () => {
    expect(HOME).toMatch(/actionItem:\s*\{[^}]*width:\s*'25%'/);
  });

  it('the tile still has no horizontal padding', () => {
    const tile = HOME.match(/actionItem:\s*\{[^}]*\}/)?.[0] ?? '';
    expect(tile).not.toMatch(/paddingHorizontal|paddingLeft|paddingRight/);
  });

  it('the icon card is still 56 wide, so it cannot widen the tile', () => {
    expect(HOME).toMatch(/actionIcon:\s*\{[\s\S]*?width:\s*56/);
  });

  it('the font-scale cap is still set', () => {
    expect(HOME).toMatch(/maxFontSizeMultiplier=\{1\.15\}/);
  });
});

describe('the balance card CTAs are pills with legible labels', () => {
  it('both CTAs are pill-shaped, not rounded rectangles', () => {
    // 12 on a 48pt button is a rounded rectangle.
    expect(BALANCE).toMatch(/actionBtn:\s*\{[\s\S]*?borderRadius:\s*999/);
  });

  it('both CTAs share a fixed height, so they cannot drift apart as the font scales', () => {
    expect(BALANCE).toMatch(/actionBtn:\s*\{[\s\S]*?height:\s*48/);
  });

  it('the secondary CTA has a ground and a border strong enough to carry white text', () => {
    /*
     * "Add Money" on a 16%-white ground was the weakest text on a card whose entire job is
     * those two actions.
     */
    const secondary = BALANCE.match(/actionSecondary:\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const fill = Number(secondary.match(/rgba\(255,255,255,([\d.]+)\)/)?.[1] ?? 0);
    expect(fill).toBeGreaterThanOrEqual(0.2);
    expect(secondary).toMatch(/borderWidth:/);
  });

  it('the primary CTA label and its icon are the same colour', () => {
    /*
     * They are one element. The label was moved to the darker `#8A2E1C` for contrast on
     * white and the chevron was left on `#9F3724`, which is the kind of split nothing else
     * would have caught.
     */
    const label = BALANCE.match(/actionTextPrimary:\s*\{[^}]*color:\s*'(#[0-9A-Fa-f]{6})'/)?.[1];
    expect(label, 'actionTextPrimary colour not found').toBeTruthy();
    const arrow = BALANCE.match(/name="arrow-up-right"[^>]*color="(#[0-9A-Fa-f]{6})"/)?.[1];
    expect(arrow, 'Send Money arrow colour not found').toBeTruthy();
    expect(arrow!.toLowerCase()).toBe(label!.toLowerCase());
  });

  it('the copy pill is distinguishable from the block it sits inside', () => {
    /*
     * At 0.20 inside a 0.14 block the pill was six points of white from its own container
     * and stopped reading as a control over the mid-tones of the gradient.
     */
    const pill = BALANCE.match(/copyPill:\s*\{[\s\S]*?\n  \}/)?.[0] ?? '';
    const block = BALANCE.match(/acctBlock:\s*\{[\s\S]*?\n  \}/)?.[0] ?? '';
    const alpha = (s: string) => Number(s.match(/backgroundColor:\s*'rgba\(255,255,255,([\d.]+)\)'/)?.[1] ?? 0);
    expect(alpha(pill), 'copyPill fill not found').toBeGreaterThan(0);
    expect(alpha(block), 'acctBlock fill not found').toBeGreaterThan(0);
    expect(alpha(pill) - alpha(block)).toBeGreaterThanOrEqual(0.1);
  });
});

describe('the bottom tab bar', () => {
  const LAYOUT = code('app/(tabs)/_layout.tsx');

  it('fills the content row with the touch target', () => {
    // Without this the pressable is only as tall as the icon+label stack and the rest of
    // the bar is dead pixels — a near-miss reads as an unresponsive app.
    expect(LAYOUT).toMatch(/tabBarItemStyle:\s*\{[^}]*flex:\s*1/);
  });

  it('keeps a computed height rather than a hardcoded one', () => {
    // A fixed 83 was 34pt too tall on an iPhone SE; the row and the inset are separate
    // terms in lib/layout.ts for that reason.
    expect(LAYOUT).toContain('height: tabBarHeight');
    expect(LAYOUT).not.toMatch(/height:\s*\d{2,}/);
  });

  it('signals the active tab with weight as well as tint', () => {
    /*
     * Tint alone is a single channel, and coral against mutedForeground at 11pt is weak —
     * weaker still for anyone who cannot separate those hues.
     */
    expect(LAYOUT).toMatch(/focused \?\s*'PlusJakartaSans_700Bold'/);
    // And every visible tab actually uses it — a helper nothing calls is not a feature.
    for (const tab of ['Home', 'Money', 'Fin', 'Cards', 'Services']) {
      expect(LAYOUT, `${tab} does not use tabLabel`).toContain(`tabLabel('${tab}')`);
    }
  });

  it('has no floating element over the tabs', () => {
    // The bar itself is the only absolutely-positioned thing; a FAB would sit on top of
    // two of the five targets.
    const absolutes = LAYOUT.match(/position:\s*'absolute'/g) ?? [];
    expect(absolutes.length).toBe(1);
  });
});
