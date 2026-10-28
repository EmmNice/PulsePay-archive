import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');

const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const HOME = code('app/(tabs)/index.tsx');
const BALANCE = code('components/BalanceCard.tsx');

describe('quick-action icons sit on a neutral ground, not a tint of themselves', () => {
  it('does not tint the icon surface with the icon colour', () => {
    expect(HOME).not.toMatch(/backgroundColor:\s*`\$\{colors\.primary\}[0-9A-Fa-f]{2}`/);
  });

  it('uses a surface token for the tile', () => {
    expect(HOME).toMatch(/styles\.actionTile,[\s\S]{0,120}backgroundColor:\s*colors\.card/);
  });

  it('gives the tile an edge, so it reads as a card on either theme', () => {
    expect(HOME).toMatch(/actionTile:\s*\{[\s\S]*?borderWidth:/);
  });

  it('keeps the glyph at full brand strength', () => {
    expect(HOME).toMatch(/color=\{colors\.primary\}/);
  });
});

describe('the label metrics the measured guard depends on are untouched', () => {
  it('the tile is still a quarter of the row', () => {
    expect(HOME).toMatch(/actionItem:\s*\{[^}]*width:\s*'25%'/);
  });

  it('the tile still has no horizontal padding', () => {
    const tile = HOME.match(/actionItem:\s*\{[^}]*\}/)?.[0] ?? '';
    expect(tile).not.toMatch(/paddingHorizontal|paddingLeft|paddingRight/);
  });

  it('the tile card is inset by the 3px the label measurement assumes', () => {
    expect(HOME).toMatch(/actionTile:\s*\{[^}]*marginHorizontal:\s*3\b/);
  });

  it('the home screen uses the 16px side padding the label measurement assumes', () => {
    expect(HOME).toMatch(/content:\s*\{\s*paddingHorizontal:\s*16\b/);
  });

  it('the font-scale cap is still set', () => {
    expect(HOME).toMatch(/maxFontSizeMultiplier=\{1\.15\}/);
  });
});

describe('the balance card CTAs are pills with legible labels', () => {
  it('both CTAs are pill-shaped, not rounded rectangles', () => {
    expect(BALANCE).toMatch(/actionBtn:\s*\{[\s\S]*?borderRadius:\s*999/);
  });

  it('both CTAs share a fixed height, so they cannot drift apart as the font scales', () => {
    expect(BALANCE).toMatch(/actionBtn:\s*\{[\s\S]*?height:\s*48/);
  });

  it('the secondary CTA has a ground and a border strong enough to carry white text', () => {
    const secondary = BALANCE.match(/actionSecondary:\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const fill = Number(secondary.match(/rgba\(255,255,255,([\d.]+)\)/)?.[1] ?? 0);
    expect(fill).toBeGreaterThanOrEqual(0.2);
    expect(secondary).toMatch(/borderWidth:/);
  });

  it('the primary CTA label and its icon are the same colour', () => {
    const label = BALANCE.match(/actionTextPrimary:\s*\{[^}]*color:\s*'(#[0-9A-Fa-f]{6})'/)?.[1];
    expect(label, 'actionTextPrimary colour not found').toBeTruthy();
    const arrow = BALANCE.match(/name="arrow-up-right"[^>]*color="(#[0-9A-Fa-f]{6})"/)?.[1];
    expect(arrow, 'Send Money arrow colour not found').toBeTruthy();
    expect(arrow!.toLowerCase()).toBe(label!.toLowerCase());
  });

  it('the copy pill is distinguishable from the block it sits inside', () => {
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
    expect(LAYOUT).toMatch(/tabBarItemStyle:\s*\{[^}]*flex:\s*1/);
  });

  it('keeps a computed height rather than a hardcoded one', () => {
    expect(LAYOUT).toContain('height: tabBarHeight');
    expect(LAYOUT).not.toMatch(/height:\s*\d{2,}/);
  });

  it('signals the active tab with weight as well as tint', () => {
    expect(LAYOUT).toMatch(/focused \?\s*'PlusJakartaSans_700Bold'/);
    for (const tab of ['Home', 'Money', 'Fin', 'Cards', 'Services']) {
      expect(LAYOUT, `${tab} does not use tabLabel`).toContain(`tabLabel('${tab}')`);
    }
  });

  it('has no floating element over the tabs', () => {
    const absolutes = LAYOUT.match(/position:\s*'absolute'/g) ?? [];
    expect(absolutes.length).toBe(1);
  });
});
