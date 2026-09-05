/**
 * The Settings screen after the auto-lock and account-row rework.
 *
 * Two of the three changes asked for were straightforward. The third — merging "Biometric
 * unlock" and "Quick sign-in" into one "Biometric Sign-In" toggle — is refused here, and the
 * refusal is the thing most worth pinning: those two controls are different powers, and the
 * codebase already carries a docblock explaining that collapsing them would mean enabling a
 * screen lock silently provisioned a password-equivalent on the handset.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { LOCK_MODES, LOCK_MODE_LABELS, DEFAULT_LOCK_MODE, isLockMode } from '../lockPolicy';

const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'settings.tsx'), 'utf8');
const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('the auto-lock selector', () => {
  it('is a row that opens a sheet, not a grid of chips on the page', () => {
    /*
     * Seven chips permanently expanded were more visual weight than the rest of the SECURITY
     * card combined, for a setting changed roughly once — and they pushed notifications, KYC
     * tier and the referral code off the first screen.
     */
    expect(code).toContain('settings-open-lock-sheet');
    expect(code).toContain('setLockSheetOpen(true)');
    expect(code).toContain('Auto-Lock App');
    // The chip grid and its styles are gone, not merely hidden.
    expect(code).not.toContain('lockChips');
    expect(code).not.toContain('lockChipText');
  });

  it('shows the current value on the row, so it reads without opening', () => {
    // The one thing the chip grid did well; losing it would be a regression dressed as tidying.
    expect(code).toContain('styles.rowValue');
    expect(code).toMatch(/rowValue[\s\S]{0,120}LOCK_MODE_LABELS\[lockMode\]/);
  });

  it('offers every duration the policy actually honours', () => {
    /*
     * The brief listed six options and omitted `3min`. Dropping it would silently move anyone
     * currently set to three minutes onto something else, and a sheet has no crowding problem
     * that removing an option would solve — so all seven are offered.
     *
     * Rendered from LOCK_MODES rather than a hand-written list, which is what keeps the
     * offered set equal to the honoured set.
     */
    expect(code).toContain('LOCK_MODES.map');
    expect(LOCK_MODES).toContain('3min');
    expect(LOCK_MODES.length).toBe(7);
    for (const mode of LOCK_MODES) {
      expect(LOCK_MODE_LABELS[mode], `${mode} needs a label`).toBeTruthy();
    }
  });

  it('takes its wording from LOCK_MODE_LABELS in both places', () => {
    // The preview and the options cannot disagree if neither hardcodes a duration.
    expect(code).not.toMatch(/'After \d+ minutes?'/);
    expect(code.match(/LOCK_MODE_LABELS/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it('closes the sheet when a duration is chosen', () => {
    expect(code).toMatch(/handleLockModeChange[\s\S]{0,200}setLockSheetOpen\(false\)/);
  });

  it('is dismissible by the backdrop and the back gesture', () => {
    // Both gestures people try. A sheet that traps you is worse than the chips were.
    expect(code).toContain('onRequestClose');
    expect(code).toMatch(/StyleSheet\.absoluteFill[\s\S]{0,200}setLockSheetOpen\(false\)/);
  });

  it('keeps the sheet clear of the navigation bar', () => {
    expect(code).toMatch(/Math\.max\(insets\.bottom, 12\)/);
  });

  it('still falls back to the default for an unrecognised stored value', () => {
    // Guards the case the sheet cannot show: a value written by a build that offered something
    // this one does not.
    expect(isLockMode('4min')).toBe(false);
    expect(isLockMode(DEFAULT_LOCK_MODE)).toBe(true);
    expect(code).toContain('DEFAULT_LOCK_MODE');
  });
});

describe('the two biometric controls stay separate', () => {
  it('does not merge them into one toggle', () => {
    /*
     * ## Why the brief is not followed here
     *
     * "Biometric unlock" lifts a privacy overlay on a session that already exists and is
     * entirely on-device. "Quick sign-in" exchanges a server-issued, device-bound credential
     * for a NEW session, standing in for the password. One switch for both would mean turning
     * on a screen lock silently provisioned a password-equivalent on the handset — a customer
     * is entitled to want either without the other.
     */
    expect(raw).toContain('Biometric unlock');
    expect(raw).toContain('Quick sign-in');
    /*
     * Checked against comment-stripped source: the docblock on that row NAMES the merged
     * control in order to explain why it was refused, and a scan that could not tell a name in
     * prose from a rendered label would forbid recording the decision.
     */
    expect(code).not.toContain('Biometric Sign-In');
  });

  it('keeps the sign-in credential behind its own switch', () => {
    // The provisioning call must remain reachable only from the Quick sign-in toggle.
    expect(code).toContain('handleQuickSignInToggle');
  });

  it('says what each one does, which is why they looked like duplicates', () => {
    /*
     * The real defect behind the complaint: this row reported only its on/off state, never its
     * purpose, so two biometric rows read as the same setting twice.
     */
    expect(raw).toMatch(/Reopen the app with your fingerprint or face/);
    expect(raw).toMatch(/instead of your password/);
  });

  it('leaves the canonical switch on the Security screen', () => {
    // Settings links; Security owns it. Two switches on one value is what caused the original
    // "are these the same setting?" report.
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
    /*
     * The one value on the screen that exists to be sent to somebody else, and it was plain
     * text — so sharing it meant reading nine case-sensitive characters aloud. Long-press
     * selection is not an answer: it is invisible and off by default on <Text>.
     */
    expect(code).toContain('settings-copy-referral');
    expect(code).toContain('handleCopyReferral');
    expect(code).toContain('Clipboard.setStringAsync');

    /*
     * And that the referral row actually WIRES it.
     *
     * The three assertions above all passed against a build where the `onCopy` prop had been
     * deleted from the call site: the button lives inside `InfoRow`, the handler still
     * existed, so nothing noticed that no row passed one and the button rendered nowhere.
     * `onCopy` is optional by design — which is exactly why its presence has to be asserted
     * at the call site rather than inferred from the component.
     */
    const call = code.slice(code.indexOf('label="Referral code"'));
    const referralRow = call.slice(0, call.indexOf('/>') + 2);
    expect(referralRow.length).toBeGreaterThan(20);
    expect(referralRow, 'the referral row must pass onCopy').toContain('onCopy=');
    expect(referralRow).toContain('handleCopyReferral');
    expect(referralRow).toContain('copied=');
  });

  it('confirms the copy, and says so when it fails', () => {
    expect(raw).toContain('Referral code copied!');
    // Silence would leave the customer pasting whatever was on the clipboard before.
    expect(raw).toMatch(/Could not copy/);
  });

  it('shows the confirmation on the row that was tapped', () => {
    // An Alert alone makes the customer dismiss something to learn it worked.
    expect(code).toContain('setReferralCopied(true)');
    expect(code).toMatch(/copied \? 'check' : 'copy'/);
  });

  it('offers no copy button on values that are not for sharing', () => {
    // `onCopy` is optional precisely so KYC Tier does not get one.
    expect(code).toMatch(/InfoRow label="KYC Tier" value=\{`Tier \$\{user\?\.kycTier \?\? 0\}`\} \/>/);
  });
});

describe('the switches look the same wherever they appear', () => {
  it('uses one track and thumb treatment for every Switch', () => {
    /*
     * Primary when on, muted when off, in every instance — asserted by counting rather than
     * by eye, because a second styling is the kind of drift that only shows up in one theme.
     */
    const switches = code.match(/<Switch/g)?.length ?? 0;
    expect(switches).toBeGreaterThan(0);
    const tracks = code.match(/trackColor=\{\{ false: colors\.border, true: `\$\{colors\.primary\}80` \}\}/g)?.length ?? 0;
    const thumbs = code.match(/thumbColor=\{[^}]*colors\.primary : colors\.mutedForeground\}/g)?.length ?? 0;
    expect(tracks).toBe(switches);
    expect(thumbs).toBe(switches);
  });
});
