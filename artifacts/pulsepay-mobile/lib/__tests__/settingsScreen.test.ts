import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { LOCK_MODES, LOCK_MODE_LABELS, DEFAULT_LOCK_MODE, isLockMode } from '../lockPolicy';

const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'settings.tsx'), 'utf8');
const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('the auto-lock selector', () => {
  it('is a row that opens a sheet, not a grid of chips on the page', () => {
    expect(code).toContain('settings-open-lock-sheet');
    expect(code).toContain('setLockSheetOpen(true)');
    expect(code).toContain('Auto-Lock App');
    expect(code).not.toContain('lockChips');
    expect(code).not.toContain('lockChipText');
  });

  it('shows the current value on the row, so it reads without opening', () => {
    expect(code).toContain('styles.rowValue');
    expect(code).toMatch(/rowValue[\s\S]{0,120}LOCK_MODE_LABELS\[lockMode\]/);
  });

  it('offers every duration the policy actually honours', () => {
    expect(code).toContain('LOCK_MODES.map');
    expect(LOCK_MODES).toContain('3min');
    expect(LOCK_MODES.length).toBe(7);
    for (const mode of LOCK_MODES) {
      expect(LOCK_MODE_LABELS[mode], `${mode} needs a label`).toBeTruthy();
    }
  });

  it('takes its wording from LOCK_MODE_LABELS in both places', () => {
    expect(code).not.toMatch(/'After \d+ minutes?'/);
    expect(code.match(/LOCK_MODE_LABELS/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it('closes the sheet when a duration is chosen', () => {
    expect(code).toMatch(/handleLockModeChange[\s\S]{0,200}setLockSheetOpen\(false\)/);
  });

  it('is dismissible by the backdrop and the back gesture', () => {
    expect(code).toContain('onRequestClose');
    expect(code).toMatch(/StyleSheet\.absoluteFill[\s\S]{0,200}setLockSheetOpen\(false\)/);
  });

  it('keeps the sheet clear of the navigation bar', () => {
    expect(code).toMatch(/Math\.max\(insets\.bottom, 12\)/);
  });

  it('still falls back to the default for an unrecognised stored value', () => {
    expect(isLockMode('4min')).toBe(false);
    expect(isLockMode(DEFAULT_LOCK_MODE)).toBe(true);
    expect(code).toContain('DEFAULT_LOCK_MODE');
  });
});

describe('the two biometric controls stay separate', () => {
  it('does not merge them into one toggle', () => {
    expect(raw).toContain('Biometric unlock');
    expect(raw).toContain('Quick sign-in');
    expect(code).not.toContain('Biometric Sign-In');
  });

  it('keeps the sign-in credential behind its own switch', () => {
    expect(code).toContain('handleQuickSignInToggle');
  });

  it('says what each one does, which is why they looked like duplicates', () => {
    expect(raw).toMatch(/Reopen the app with your fingerprint or face/);
    expect(raw).toMatch(/instead of your password/);
  });

  it('leaves the canonical switch on the Security screen', () => {
    expect(code).toContain('settings-open-security');
  });
});

describe('settings holds settings, not account details', () => {
  it('does not repeat the KYC tier or referral code, which have their own screens', () => {
    expect(code).not.toContain('KYC Tier');
    expect(code).not.toContain('Referral code');
    expect(code).not.toContain('>ACCOUNT<');
  });
});

describe('the switches look the same wherever they appear', () => {
  it('uses one track and thumb treatment for every Switch', () => {
    const switches = code.match(/<Switch/g)?.length ?? 0;
    expect(switches).toBeGreaterThan(0);
    const tracks = code.match(/trackColor=\{\{ false: colors\.border, true: `\$\{colors\.primary\}80` \}\}/g)?.length ?? 0;
    const thumbs = code.match(/thumbColor=\{[^}]*colors\.primary : colors\.mutedForeground\}/g)?.length ?? 0;
    expect(tracks).toBe(switches);
    expect(thumbs).toBe(switches);
  });
});
