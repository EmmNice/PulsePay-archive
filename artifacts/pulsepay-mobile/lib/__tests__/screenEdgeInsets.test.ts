import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const APP_DIR = path.join(__dirname, '..', '..', 'app');

function strip(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function screenFiles(dir = APP_DIR): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : screenFiles(full);
    return entry.isFile() && entry.name.endsWith('.tsx') ? [full] : [];
  });
}

const COMPONENT_DIR = path.join(__dirname, '..', '..', 'components');

const screens = [
  ...screenFiles().map((file) => ({
    label: path.relative(APP_DIR, file),
    code: strip(fs.readFileSync(file, 'utf8')),
  })),
  ...screenFiles(COMPONENT_DIR).map((file) => ({
    label: `components/${path.relative(COMPONENT_DIR, file)}`,
    code: strip(fs.readFileSync(file, 'utf8')),
  })),
];

describe('both screen edges are accounted for', () => {
  it('finds screens to check at all', () => {
    expect(screens.length).toBeGreaterThan(25);
  });

  const ACCOUNTS_FOR_BOTTOM = /insets\.bottom|tabBarClearance|bottomPad/;

  it.each(screens.filter((s) => /insets\.top/.test(s.code)).map((s) => [s.label, s.code]))(
    '%s uses insets.top, so it also accounts for the bottom edge',
    (label, code) => {
      expect(
        ACCOUNTS_FOR_BOTTOM.test(code),
        `${label} pads its header with insets.top but accounts for the bottom edge with ` +
          `nothing. Whatever sits last in its scroll container runs flush into the Android ` +
          `navigation bar, and if that is a button, part of its tap target belongs to the OS. ` +
          `Add paddingBottom: Math.max(insets.bottom, 12) + 16 to the scroll content, or ` +
          `tabBarClearance if this is a tab screen.`,
      ).toBe(true);
    },
  );
});

const INLINE_CTA_SCREENS = [
  'send-internal',
  'add-money',
  'airtime',
  'vault-create',
  'vault-detail',
] as const;

function screenCode(name: string): string {
  return strip(fs.readFileSync(path.join(APP_DIR, `${name}.tsx`), 'utf8'));
}

describe.each(INLINE_CTA_SCREENS)('%s: an inline CTA needs real clearance', (name) => {
  const code = screenCode(name);

  it('has a scroll container at all', () => {
    expect(code).toContain('<ScrollView');
  });

  it('sizes that container explicitly rather than relying on a default', () => {
    expect(code).toMatch(/<ScrollView\s+style=\{styles\.flex\}/);
  });

  it('takes its bottom clearance from the device, not from a constant', () => {
    expect(code).toMatch(/paddingBottom:\s*Math\.max\(insets\.bottom/);
  });

  it('reserves no three-figure bottom padding', () => {
    const offenders = [...code.matchAll(/paddingBottom:\s*(\d{3,})/g)].map((m) => m[1]);
    expect(
      offenders,
      `${name} hardcodes ${offenders.join(', ')}px of bottom padding. The inset at the call ` +
        `site already covers the navigation bar; this is dead air on top of it.`,
    ).toEqual([]);
  });

  it('lets short content fill the height instead of clustering at the top', () => {
    const at = code.indexOf('content: {');
    expect(at, `${name} should declare a \`content\` style`).toBeGreaterThan(-1);
    expect(code.slice(at, code.indexOf('}', at) + 1)).toContain('flexGrow: 1');
  });
});

describe('a bottom sheet derives its clearance from the inset', () => {
  const BOTTOM_ANCHORED = (code: string) =>
    code.includes('<Modal') && code.includes("justifyContent: 'flex-end'");

  const SHEET_STYLE = /^ {2}([A-Za-z]*[Ss]heet)\s*:\s*\{([^}]*)\}/gm;

  const sheetScreens = screens.filter((s) => BOTTOM_ANCHORED(s.code));

  it('finds bottom sheets to check at all', () => {
    expect(sheetScreens.length).toBeGreaterThan(5);
  });

  it.each(sheetScreens.map((s) => [s.label, s.code]))(
    '%s: no sheet container hardcodes its bottom padding',
    (label, code) => {
      const offenders: string[] = [];
      for (const [, name, body] of code.matchAll(SHEET_STYLE)) {
        if (/paddingBottom:\s*[0-9]/.test(body)) offenders.push(name);
      }
      expect(
        offenders,
        `${label} hardcodes paddingBottom on ${offenders.join(', ')}. A sheet overlays the tab bar, ` +
          `so the only thing below it is the system navigation — the clearance must come from ` +
          `bottomPad / insets.bottom. A literal is correct on one device family and puts the last ` +
          `line of the sheet under the Android navigation buttons everywhere else.`,
      ).toEqual([]);
    },
  );

  it('the subscriptions sheet in particular reserves the inset', () => {
    const subs = screens.find((s) => s.label === 'subscriptions.tsx');
    expect(subs, 'app/subscriptions.tsx must be in the walk').toBeTruthy();
    expect(subs!.code).toContain('paddingBottom: bottomPad + SHEET_BOTTOM_BREATHING_ROOM');
  });
});
