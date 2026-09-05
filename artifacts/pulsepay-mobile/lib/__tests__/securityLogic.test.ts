import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_DEVICE_MODEL_LENGTH,
  deviceIconName,
  deviceName,
  partitionSessions,
  sanitiseDeviceModel,
  securityPosture,
  validatePasswordChange,
  type SessionRow,
} from '../securityLogic';

const session = (over: Partial<SessionRow>): SessionRow => ({
  id: 1,
  deviceInfo: null,
  ipAddress: null,
  lastActive: null,
  createdAt: null,
  isCurrent: false,
  ...over,
});

describe('deviceName', () => {
  it('combines browser and OS when both are present', () => {
    expect(deviceName('Mozilla/5.0 (iPhone) Safari/604')).toBe('Safari on iPhone');
    expect(deviceName('Mozilla/5.0 (Windows NT) Chrome/120')).toBe('Chrome on Windows');
  });
  it('falls back to a single known part', () => {
    expect(deviceName('Android 14 something')).toBe('Android');
  });
  it('never invents a name', () => {
    expect(deviceName(null)).toBe('Unknown device');
    expect(deviceName('totally opaque agent')).toBe('Unknown device');
  });
});

describe('deviceIconName', () => {
  it('picks a phone, desktop or generic icon', () => {
    expect(deviceIconName('iPhone Safari')).toBe('smartphone');
    expect(deviceIconName('Android')).toBe('smartphone');
    expect(deviceIconName('Macintosh')).toBe('monitor');
    expect(deviceIconName('Windows')).toBe('monitor');
    expect(deviceIconName(null)).toBe('hard-drive');
  });
});

describe('partitionSessions', () => {
  it('separates the current session from the others', () => {
    const { current, others } = partitionSessions([
      session({ id: 1, isCurrent: true }),
      session({ id: 2 }),
      session({ id: 3 }),
    ]);
    expect(current?.id).toBe(1);
    expect(others.map((s) => s.id)).toEqual([2, 3]);
  });
  it('handles no current session', () => {
    const { current, others } = partitionSessions([session({ id: 2 }), session({ id: 3 })]);
    expect(current).toBeNull();
    expect(others).toHaveLength(2);
  });
});

describe('validatePasswordChange', () => {
  it('requires current password and an 8-char new password', () => {
    const v = validatePasswordChange({ currentPassword: '', newPassword: 'short', confirmPassword: 'short' });
    expect(v.valid).toBe(false);
    expect(v.errors.currentPassword).toBeDefined();
    expect(v.errors.newPassword).toBeDefined();
  });
  it('rejects reusing the current password', () => {
    const v = validatePasswordChange({ currentPassword: 'samepass1', newPassword: 'samepass1', confirmPassword: 'samepass1' });
    expect(v.errors.newPassword).toBeDefined();
  });
  it('requires the confirmation to match', () => {
    const v = validatePasswordChange({ currentPassword: 'old', newPassword: 'newpass12', confirmPassword: 'different' });
    expect(v.errors.confirmPassword).toBeDefined();
  });
  it('passes a well-formed change', () => {
    expect(validatePasswordChange({ currentPassword: 'oldpass12', newPassword: 'newpass34', confirmPassword: 'newpass34' }).valid).toBe(true);
  });
});

describe('securityPosture', () => {
  it('is secure only with a PIN and a verified tier', () => {
    expect(securityPosture(true, 1).secure).toBe(true);
    expect(securityPosture(true, 0).secure).toBe(false);
    expect(securityPosture(false, 2).secure).toBe(false);
  });
  it('prioritises the missing-PIN message', () => {
    expect(securityPosture(false, 2).message).toMatch(/transfer PIN/i);
    expect(securityPosture(true, 0).message).toMatch(/identity/i);
  });
});


/**
 * Device models — the rule, written and tested before anything produces one.
 *
 * Nothing sends a model today: it needs `expo-device`, which is not in the shipped binary
 * (see DEFERRED_UNTIL_NATIVE_BUILD), and it needs a decision about trusting a
 * client-supplied label that `describeSessionDevice` in the api-server currently refuses
 * to make. These tests pin the sanitisation so whoever turns it on is not writing the
 * rule under deadline, and pin the no-model behaviour so the deferral cannot regress the
 * screen as it stands.
 */
describe('sanitiseDeviceModel', () => {
  it('passes a real model through unchanged', () => {
    for (const model of ['Pixel 8 Pro', 'iPhone 15 Pro Max', 'SM-A546E', 'Redmi Note 12']) {
      expect(sanitiseDeviceModel(model)).toBe(model);
    }
  });

  it('strips punctuation that could imitate the row separator', () => {
    // The row renders "model · platform". A model containing its own separator could
    // present itself as two facts, one of which the server never said.
    expect(sanitiseDeviceModel('Pixel · PulsePay app on Android')).toBe('Pixel PulsePay app on Android');
    expect(sanitiseDeviceModel('Pixel<b>8</b>')).toBe('Pixelb8b');
  });

  it('collapses whitespace, so spaces cannot fake columns', () => {
    expect(sanitiseDeviceModel('Pixel      8      Pro')).toBe('Pixel 8 Pro');
  });

  it('trims, so one label cannot be padded to read like another', () => {
    expect(sanitiseDeviceModel('   Pixel 8   ')).toBe('Pixel 8');
  });

  it('caps the length and does not leave a trailing space behind the cut', () => {
    const long = sanitiseDeviceModel('A'.repeat(200));
    expect(long).toHaveLength(MAX_DEVICE_MODEL_LENGTH);

    // Slicing mid-gap would otherwise leave "Word " with a dangling space.
    const cut = sanitiseDeviceModel(`${'A'.repeat(MAX_DEVICE_MODEL_LENGTH - 1)} BBBB`);
    expect(cut).toBe('A'.repeat(MAX_DEVICE_MODEL_LENGTH - 1));
  });

  it('returns null rather than an empty label', () => {
    // A caller treating '' as a name would render a session row with no label at all —
    // worse than the generic string it replaced.
    expect(sanitiseDeviceModel('')).toBeNull();
    expect(sanitiseDeviceModel('   ')).toBeNull();
    expect(sanitiseDeviceModel('···')).toBeNull();
  });

  it('refuses anything that is not a string, without throwing', () => {
    for (const junk of [null, undefined, 42, {}, [], true]) {
      expect(() => sanitiseDeviceModel(junk)).not.toThrow();
      expect(sanitiseDeviceModel(junk)).toBeNull();
    }
  });
});

describe('deviceName with a model', () => {
  it('renders the model alongside the server-derived platform, model first', () => {
    /*
     * Both halves, deliberately. The model is what a customer recognises; the platform is
     * what the SERVER derived and a client cannot choose. Keeping both means a spoofed
     * model still cannot misrepresent what kind of session it is.
     */
    expect(deviceName('PulsePay app on Android', 'Pixel 8 Pro')).toBe(
      'Pixel 8 Pro · PulsePay app on Android',
    );
  });

  it('falls back to the model alone when there is no platform label', () => {
    expect(deviceName(null, 'Pixel 8 Pro')).toBe('Pixel 8 Pro');
    expect(deviceName('totally opaque agent', 'Pixel 8 Pro')).toBe('Pixel 8 Pro');
  });

  it('sanitises the model on the way to the screen, not before it', () => {
    expect(deviceName(null, '  Pixel   8  ')).toBe('Pixel 8');
  });

  it('behaves exactly as before when no model is supplied — which is every response today', () => {
    expect(deviceName('PulsePay app on Android')).toBe('PulsePay app on Android');
    expect(deviceName('PulsePay app on Android', null)).toBe('PulsePay app on Android');
    expect(deviceName('PulsePay app on Android', undefined)).toBe('PulsePay app on Android');
    expect(deviceName('Mozilla/5.0 (iPhone) Safari/604')).toBe('Safari on iPhone');
    expect(deviceName(null)).toBe('Unknown device');
  });

  it('does not let an unusable model downgrade a good platform label', () => {
    // A rejected model must leave the row reading as it did, not blank it.
    expect(deviceName('PulsePay app on Android', '···')).toBe('PulsePay app on Android');
  });
});


/**
 * The Security screen's layout contract, asserted from source.
 *
 * `app/security.tsx` imports react-native, so it cannot be rendered here — the same
 * constraint biometricPinAuth.test.ts and appLock.test.ts work around, by the same
 * technique. What is pinned is the small set of values the brief actually specified, so
 * "uniform 16pt rows" does not quietly drift back to 14 the next time somebody adjusts a
 * row.
 */
describe('the Security screen layout', () => {
  const src = readFileSync(join(import.meta.dirname, '..', '..', 'app', 'security.tsx'), 'utf8');

  it('pads the scroll content 16 on every edge, with 16 at the top', () => {
    expect(src).toContain('content: { paddingHorizontal: 16, paddingTop: 16, gap: 12 }');
  });

  it('keeps the safe-area inset in the bottom padding as well as the 32', () => {
    /*
     * `bottomPad + 32`, not a bare 32. Dropping the inset would put the last row under
     * the Android system nav bar — the same class of mistake as the pay-bar clearance
     * work in #325, in the opposite direction.
     */
    expect(src).toContain('paddingBottom: bottomPad + 32');
  });

  it('uses 16pt padding on both kinds of list row, uniformly', () => {
    const rows = [...src.matchAll(/(?:^|\n)\s{2}(?:session)?[rR]ow: \{[^}]*\}/g)].map((m) => m[0]);
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row).toContain('paddingHorizontal: 16');
      expect(row).toContain('paddingVertical: 16');
    }
  });

  it('tints the icon tiles with the brand colour rather than a neutral', () => {
    expect(src).toContain('backgroundColor: `${colors.primary}18`');
    expect(src).not.toContain('backgroundColor: colors.muted');
  });

  it('groups the status pill with the chevron 8pt apart', () => {
    expect(src).toContain('rowTrailing: { flexDirection: \'row\', alignItems: \'center\', gap: 8 }');
    expect(src).toContain('<View style={styles.rowTrailing}>');
  });

  it('gives the first and last rows the card radius so the card cannot clip them', () => {
    expect(src).toContain('const CARD_RADIUS = 16');
    expect(src).toContain('borderTopLeftRadius: CARD_RADIUS');
    expect(src).toContain('borderBottomLeftRadius: CARD_RADIUS');
    // The card must use the same constant, or the corners disagree by a pixel.
    expect(src).toContain('borderRadius: CARD_RADIUS, overflow: \'hidden\'');
  });

  it('marks Transaction PIN as the first row, which is the one that was clipping', () => {
    expect(src).toMatch(/<Row\s+first\s+icon="key"\s+title="Transaction PIN"/);
  });

  it('renders the biometric explanation as a titled banner with a 3pt accent', () => {
    expect(src).toContain('Security Tip');
    expect(src).toContain('borderLeftWidth: 3');
    expect(src).toContain('borderLeftColor: colors.primary');
    // The old grey-caption treatment is gone, not merely restyled around.
    expect(src).not.toContain('inlineNoteText');
  });

  it('does not import expo-device, which is not in the shipped binary', () => {
    /*
     * nativeBinaryContract.test.ts scans for this repo-wide, but asserting it here too
     * puts the failure next to the feature that wants the module — so whoever adds the
     * import finds out from the test named after the screen.
     */
    expect(src).not.toContain('expo-device');
  });
});
