import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.join(__dirname, '..', '..', '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
}

function webLightVars(): Record<string, string> {
  const css = read('artifacts/pulsepay-web/src/index.css');
  const start = css.indexOf(':root');
  const end = css.indexOf('.dark');
  expect(start, 'index.css should declare :root').toBeGreaterThan(-1);
  expect(end, 'index.css should declare a .dark scope').toBeGreaterThan(start);
  const root = css.slice(start, end);
  const vars: Record<string, string> = {};
  for (const m of root.matchAll(/(--[\w-]+):\s*([^;]+);/g)) vars[m[1]!] = m[2]!.trim();
  return vars;
}

function mobileLightTokens(): Record<string, string> {
  const source = read('artifacts/pulsepay-mobile/constants/colors.ts');
  const start = source.indexOf('light: {');
  const end = source.indexOf('dark: {');
  expect(start, 'colors.ts should declare a light palette').toBeGreaterThan(-1);
  expect(end, 'colors.ts should declare a dark palette').toBeGreaterThan(start);
  const block = source.slice(start, end);
  const tokens: Record<string, string> = {};
  for (const m of block.matchAll(/(\w+):\s*'(#[0-9A-Fa-f]{6})'/g)) tokens[m[1]!] = m[2]!.toUpperCase();
  return tokens;
}

function hslToRgb(value: string): [number, number, number] | null {
  const m = value.match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/);
  if (!m) return null;
  const h = Number(m[1]);
  const s = Number(m[2]) / 100;
  const l = Number(m[3]) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let rgb: [number, number, number];
  if (hp < 1) rgb = [c, x, 0];
  else if (hp < 2) rgb = [x, c, 0];
  else if (hp < 3) rgb = [0, c, x];
  else if (hp < 4) rgb = [0, x, c];
  else if (hp < 5) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  const m0 = l - c / 2;
  return rgb.map((v) => Math.round((v + m0) * 255)) as [number, number, number];
}

const hexToRgb = (hex: string): [number, number, number] =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

function channelDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.max(...a.map((c, i) => Math.abs(c - b[i]!)));
}

const TRANSCRIBED: Record<string, string> = {
  primary: '--primary',
  primaryFill: '--primary-fill',
  primaryForeground: '--primary-foreground',
  background: '--background',
  card: '--card',
  cardForeground: '--card-foreground',
  border: '--card-border',
  input: '--input',
  foreground: '--foreground',
  mutedForeground: '--muted-foreground',
  secondary: '--secondary',
  muted: '--muted',
  accent: '--accent',
  destructiveForeground: '--destructive-foreground',
  successForeground: '--success-foreground',
  creditForeground: '--success-foreground',
  warningForeground: '--warning-foreground',
};

const ROUNDING_TOLERANCE = 2;

const KNOWN_DIVERGENCES: Record<string, { webVar: string; maxDistance: number; why: string }> = {
  warning: {
    webVar: '--warning',
    maxDistance: 24,
    why: 'mobile #9A5B0F is deeper; 5.42:1 on white against web #B25B10 at 4.78:1',
  },
  secondaryForeground: {
    webVar: '--secondary-foreground',
    maxDistance: 11,
    why: 'mobile reuses its ink #151A21 where web lifts to 215 22% 14%',
  },
  destructive: { webVar: '--destructive', maxDistance: 5, why: 'hand-tuned, both pass AA on white' },
  accentForeground: { webVar: '--accent-foreground', maxDistance: 4, why: 'hand-tuned deep coral' },
  credit: { webVar: '--success', maxDistance: 3, why: 'hand-tuned, both pass AA on white' },
  success: {
    webVar: '--success',
    maxDistance: 156,
    why: 'mobile retired green for completed operations; web --success not yet migrated',
  },
};

describe('the mobile palette is derived from the web one', () => {
  const web = webLightVars();
  const mobile = mobileLightTokens();

  it('found both token sets', () => {
    expect(Object.keys(web).length).toBeGreaterThan(30);
    expect(Object.keys(mobile).length).toBeGreaterThan(15);
  });

  it.each(Object.entries(TRANSCRIBED))(
    '%s matches %s within rounding',
    (token, webVar) => {
      const raw = web[webVar];
      expect(raw, `${webVar} should exist in index.css`).toBeTruthy();
      const wanted = hslToRgb(raw!);
      expect(wanted, `${webVar} should be an HSL triplet, got "${raw}"`).not.toBeNull();
      const actual = mobile[token];
      expect(actual, `${token} should exist in colors.ts`).toBeTruthy();

      const distance = channelDistance(wanted!, hexToRgb(actual!));
      expect(
        distance,
        `${token} (${actual}) is ${distance}/255 from ${webVar} (${raw}). ` +
          `If the web token changed on purpose, transcribe it here; if this is a new ` +
          `divergence, it belongs in KNOWN_DIVERGENCES with a reason.`,
      ).toBeLessThanOrEqual(ROUNDING_TOLERANCE);
    },
  );

  it.each(Object.entries(KNOWN_DIVERGENCES))(
    '%s diverges by no more than the distance already recorded',
    (token, { webVar, maxDistance }) => {
      const wanted = hslToRgb(web[webVar]!);
      expect(wanted, `${webVar} should be an HSL triplet`).not.toBeNull();
      const distance = channelDistance(wanted!, hexToRgb(mobile[token]!));
      expect(
        distance,
        `${token} has drifted further from ${webVar} (now ${distance}/255, recorded ${maxDistance}).`,
      ).toBeLessThanOrEqual(maxDistance);
    },
  );

  it('accounts for every colour in the mobile light palette', () => {
    const ALIASES = ['text', 'tint'];
    // Mobile-only: the icon tiles on menu screens. The web has no equivalent surface.
    const MOBILE_ONLY = ['tile', 'tileInk'];
    const accounted = new Set([
      ...Object.keys(TRANSCRIBED),
      ...Object.keys(KNOWN_DIVERGENCES),
      ...ALIASES,
      ...MOBILE_ONLY,
    ]);
    const unaccounted = Object.keys(mobile).filter((t) => !accounted.has(t));
    expect(
      unaccounted,
      `these mobile tokens have no recorded web source: ${unaccounted.join(', ')}`,
    ).toEqual([]);
  });

  it('keeps the Expo template aliases pointing at the real tokens', () => {
    expect(mobile.text).toBe(mobile.foreground);
    expect(mobile.tint).toBe(mobile.primary);
  });

  it('keeps coral as one brand hue across both clients', () => {
    for (const webVar of ['--primary', '--primary-fill', '--background', '--card']) {
      const hue = Number(web[webVar]!.match(/^(\d+)/)![1]);
      expect(hue, `${webVar} should sit on the coral hue`).toBeLessThanOrEqual(20);
    }
    for (const token of ['primary', 'primaryFill', 'background', 'card']) {
      const [r, g, b] = hexToRgb(mobile[token]!);
      expect(r, `${token} (${mobile[token]}) should be warm, not blue`).toBeGreaterThan(b);
      expect(r).toBeGreaterThanOrEqual(g);
    }
  });

  it('does not put white text on the identity coral', () => {
    expect(mobile.primary).not.toBe(mobile.primaryFill);
    const luminance = (hex: string) => {
      const [r, g, b] = hexToRgb(hex).map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const onWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);
    expect(onWhite(mobile.primaryFill!)).toBeGreaterThan(onWhite(mobile.primary!));
    expect(onWhite(mobile.primaryFill!)).toBeGreaterThanOrEqual(4.5);
  });

  it('records that mobile has no spacing or typography tokens', () => {
    const mobileConstants = read('artifacts/pulsepay-mobile/constants/colors.ts');
    expect(mobileConstants).not.toContain('spacing');
    expect(mobileConstants).toContain('radius');
    expect(read('artifacts/pulsepay-mobile/lib/layout.ts')).toMatch(/TAB_BAR_ROW|WEB_HEADER_HEIGHT/);
  });
});
