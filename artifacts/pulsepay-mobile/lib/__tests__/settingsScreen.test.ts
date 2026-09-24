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

describe('the account rows', () => {
  it('pads to 16 vertically and horizontally', () => {
    const at = code.indexOf('row: { flexDirection');
    expect(at).toBeGreaterThan(-1);
    const rule = code.slice(at, code.indexOf('}', at) + 1);
    expect(rule).toContain('paddingVertical: 16');
    expect(rule).toContain('paddingHorizontal: 16');
  });

  it('gives the referral code a copy button', () => {
    expect(code).toContain('settings-copy-referral');
    expect(code).toContain('handleCopyReferral');
    expect(code).toContain('Clipboard.setStringAsync');

    const call = code.slice(code.indexOf('label="Referral code"'));
    const referralRow = call.slice(0, call.indexOf('/>') + 2);
    expect(referralRow.length).toBeGreaterThan(20);
    expect(referralRow, 'the referral row must pass onCopy').toContain('onCopy=');
    expect(referralRow).toContain('handleCopyReferral');
    expect(referralRow).toContain('copied=');
  });

  it('confirms the copy, and says so when it fails', () => {
    expect(raw).toContain('Referral code copied!');
    expect(raw).toMatch(/Could not copy/);
  });

  it('shows the confirmation on the row that was tapped', () => {
    expect(code).toContain('setReferralCopied(true)');
    expect(code).toMatch(/copied \? 'check' : 'copy'/);
  });

  it('offers no copy button on values that are not for sharing', () => {
    expect(code).toMatch(/InfoRow label="KYC Tier" value=\{`Tier \$\{user\?\.kycTier \?\? 0\}`\} \/>/);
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
