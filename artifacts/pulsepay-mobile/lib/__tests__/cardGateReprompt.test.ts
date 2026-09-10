/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Cards → authenticate → Home → NO prompt → Cards → authenticate.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The exact regression asked for. The bug: after leaving Cards for Home, the fingerprint sheet
 * reappeared on Home, because the Cards tab never unmounts and — on the Cards → Home transition —
 * the session re-locked and the gate remounted at the same moment, and the freshly-remounted gate
 * auto-fired the sheet with nothing checking that a card screen was actually on screen.
 *
 * ## Why this is a simulation, and why it is still a real test
 *
 * The three moving parts are React effects in files that import `expo-router` and react-native, so
 * they cannot be imported into a unit test — the same wall documented in `screenInstanceLogic.ts`.
 * What CAN be imported are the pure pieces those effects are built from, and this test drives the
 * real ones:
 *
 *   - `hasLeftScreen` / `isInsideScreen` — the ACTUAL logic behind `useScreenInstance` (the remount)
 *     and behind `CardSessionContext`'s `insideSection` (they mirror each other on card prefixes,
 *     which `freshScreenState.test.ts` and `cardSectionPinGate.test.ts` pin from the other side).
 *   - `shouldAutoPromptBiometric` — the ACTUAL decision the gate calls to raise the sheet.
 *
 * The only glue written here is the wiring the bug lived in: "leaving remounts the gate, which
 * resets its per-mount prompt guard" and "leaving the section re-locks the session". That glue is
 * what is under test, so modelling it explicitly is the point rather than a cheat — if the wiring
 * in the app diverges from this model, the accompanying source assertions in
 * `cardSectionPinGate.test.ts` fail.
 */
import { describe, expect, it } from 'vitest';
import { hasLeftScreen, isInsideScreen } from '../screenInstanceLogic';
import { shouldAutoPromptBiometric } from '../cardGateLogic';

/** Mirrors `CARD_SECTION_PREFIXES` in `CardSessionContext`. */
const CARD_SECTION_ROUTES = ['/cards', '/card-detail', '/create-card'] as const;

/**
 * A faithful model of the three wired pieces, stepped one navigation at a time.
 *
 * State that survives across steps, exactly as in the app:
 *   - `unlocked`  — the session, held above the navigator (`CardSessionContext`).
 *   - `autoPrompted` — the gate's per-MOUNT ref; it survives re-renders but is wiped on remount.
 *
 * Per step it applies, in the same order the app does on a pathname change:
 *   1. re-lock when the route is not inside the section (`CardSessionContext`);
 *   2. remount the gate when the route has LEFT the section, which resets `autoPrompted`
 *      (`useScreenInstance` bumping the key on `CardsScreen`);
 *   3. evaluate the gate's auto-prompt decision for the new route.
 *
 * A "prompt" that succeeds unlocks the session, as authenticating does. It records every step so a
 * test can assert not just the final state but that the sheet did NOT appear on the wrong one.
 */
function runNavigation(
  steps: string[],
  opts: { hasPin: boolean; biometricAvailable: boolean; authenticateWhenPrompted: boolean },
) {
  let unlocked = false;
  let autoPrompted = false; // per-mount; the gate starts mounted on the first card route
  let previous: string | null = null;

  const log: Array<{ route: string; promptedHere: boolean; unlockedAfter: boolean }> = [];

  for (const route of steps) {
    // 1. Session re-locks the instant the route is not a card route.
    const insideSection = isInsideScreen(CARD_SECTION_ROUTES, route);
    if (!insideSection) unlocked = false;

    // 2. Leaving the section remounts the Cards subtree, resetting the gate's per-mount guard.
    if (hasLeftScreen(CARD_SECTION_ROUTES, previous, route)) {
      autoPrompted = false;
    }

    // 3. The gate's auto-prompt decision, for this route.
    const gated = opts.hasPin && !unlocked;
    const willPrompt = shouldAutoPromptBiometric({
      gated,
      insideSection,
      biometricAvailable: opts.biometricAvailable,
      alreadyPromptedThisMount: autoPrompted,
    });

    if (willPrompt) {
      autoPrompted = true;
      if (opts.authenticateWhenPrompted) unlocked = true;
    }

    log.push({ route, promptedHere: willPrompt, unlockedAfter: unlocked });
    previous = route;
  }

  return log;
}

const HAS_BIOMETRIC = { hasPin: true, biometricAvailable: true, authenticateWhenPrompted: true };

describe('the biometric is requested only when entering the card section', () => {
  it('Cards → authenticate → Home → (no prompt) → Cards → authenticate', () => {
    const log = runNavigation(['/cards', '/', '/cards'], HAS_BIOMETRIC);

    // Entering Cards prompts, and authenticating unlocks.
    expect(log[0]).toEqual({ route: '/cards', promptedHere: true, unlockedAfter: true });

    // Home does NOT prompt — this is the whole bug. It also leaves the session locked.
    expect(log[1]).toEqual({ route: '/', promptedHere: false, unlockedAfter: false });

    // Re-entering Cards prompts again, as required.
    expect(log[2]).toEqual({ route: '/cards', promptedHere: true, unlockedAfter: true });
  });

  it('never prompts on Home no matter how many times the section is left and re-entered', () => {
    const log = runNavigation(
      ['/cards', '/', '/cards', '/', '/money', '/', '/cards'],
      HAS_BIOMETRIC,
    );
    const promptsOffSection = log.filter((s) => s.promptedHere && !s.route.startsWith('/cards'));
    expect(promptsOffSection).toEqual([]);

    // And every genuine ENTRY of Cards prompted.
    expect(log.filter((s) => s.route === '/cards').every((s) => s.promptedHere)).toBe(true);
  });

  it('does not re-prompt while moving DEEPER into the section', () => {
    /*
     * Opening a card (`/card-detail`) or the create flow (`/create-card`) is not leaving. The
     * session stays unlocked and no second sheet appears — the original defect this whole design
     * was built to prevent, in a different disguise.
     */
    const log = runNavigation(
      ['/cards', '/card-detail', '/cards', '/create-card', '/cards'],
      HAS_BIOMETRIC,
    );
    // Only the first arrival prompts; everything after is inside an already-unlocked section.
    expect(log.map((s) => s.promptedHere)).toEqual([true, false, false, false, false]);
    expect(log.every((s) => s.unlockedAfter)).toBe(true);
  });

  it('re-prompts on true re-entry after the session was ended by leaving', () => {
    // Leave to another tab (ends the session), come back much later: a fresh prompt is correct.
    const log = runNavigation(['/cards', '/money', '/cards'], HAS_BIOMETRIC);
    expect(log[0]!.promptedHere).toBe(true);
    expect(log[1]!.promptedHere).toBe(false); // /money
    expect(log[2]!.promptedHere).toBe(true); // back on /cards
  });

  it('a customer who CANCELS the sheet is not re-prompted until they leave and return', () => {
    // authenticateWhenPrompted:false models cancelling — the sheet was shown but not satisfied.
    const log = runNavigation(['/cards', '/cards'], {
      hasPin: true,
      biometricAvailable: true,
      authenticateWhenPrompted: false,
    });
    // Prompted once on entry; the second render of the same mounted gate does not re-raise it.
    expect(log[0]!.promptedHere).toBe(true);
    expect(log[1]!.promptedHere).toBe(false);
  });

  it('never prompts for a customer with no PIN, or a device with no biometric', () => {
    expect(
      runNavigation(['/cards', '/', '/cards'], {
        hasPin: false,
        biometricAvailable: true,
        authenticateWhenPrompted: true,
      }).some((s) => s.promptedHere),
    ).toBe(false);

    expect(
      runNavigation(['/cards', '/', '/cards'], {
        hasPin: true,
        biometricAvailable: false,
        authenticateWhenPrompted: true,
      }).some((s) => s.promptedHere),
    ).toBe(false);
  });
});

describe('shouldAutoPromptBiometric — the decision in isolation', () => {
  const base = {
    gated: true,
    insideSection: true,
    biometricAvailable: true,
    alreadyPromptedThisMount: false,
  };

  it('fires only when all four hold', () => {
    expect(shouldAutoPromptBiometric(base)).toBe(true);
  });

  it('never fires off-section, which is the reported bug', () => {
    expect(shouldAutoPromptBiometric({ ...base, insideSection: false })).toBe(false);
  });

  it('never fires when already unlocked, or already prompted this mount', () => {
    expect(shouldAutoPromptBiometric({ ...base, gated: false })).toBe(false);
    expect(shouldAutoPromptBiometric({ ...base, alreadyPromptedThisMount: true })).toBe(false);
  });

  it('never fires without an enrolled biometric', () => {
    expect(shouldAutoPromptBiometric({ ...base, biometricAvailable: false })).toBe(false);
  });
});
