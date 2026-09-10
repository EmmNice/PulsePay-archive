/**
 * When may the card gate AUTO-FIRE the biometric sheet? The pure, testable half of
 * `components/SectionPinGate`.
 *
 * ## The bug this is extracted to fix
 *
 * Reported directly: entering Cards correctly asks for the fingerprint, but after leaving Cards for
 * Home the fingerprint sheet appears AGAIN — on Home, where no card screen is being entered. Then
 * entering Cards may not prompt, and leaving it prompts once more.
 *
 * The cause is an interaction between two mechanisms that both fire on the single Cards → Home
 * transition, neither wrong on its own:
 *
 *   1. `CardSessionContext` re-locks the session the instant the route is no longer a card route
 *      (`if (!isCardSectionRoute(pathname)) lock()`), so `gated` flips back to `true`.
 *   2. `useScreenInstance` remounts the Cards subtree when the route leaves the section, to clear
 *      stale card state (a decrypted PAN, a half-typed PIN). The remount reinitialises the gate's
 *      `autoPrompted` ref back to `false`.
 *
 * Tab screens never unmount (`(tabs)/_layout.tsx` sets no `unmountOnBlur`), so the Cards tab is
 * still mounted underneath Home. The remounted gate's mount effect then sees `gated === true` and
 * `autoPrompted === false` and fires the OS biometric sheet — while the customer is looking at Home.
 * The sheet is a system-modal, so it appears over whatever is on screen.
 *
 * ## The fix, as one predicate
 *
 * The gate must not auto-prompt merely because it is locked and freshly mounted. It must also be
 * the case that the card section is ACTUALLY the current route. `insideSection` carries that, from
 * `CardSessionContext` (`isCardSectionRoute(pathname)`), and the effect that fires the sheet both
 * guards on it and depends on it — so leaving Cards cannot prompt (insideSection false), and
 * returning to Cards re-runs the effect (insideSection false → true) and prompts again as required.
 *
 * ## Why this lives in a module with no imports
 *
 * `SectionPinGate.tsx` pulls in React, react-native and expo — importing it into a test drags a
 * JSX transform that the test runner rejects, the same wall `lib/screenInstanceLogic.ts` and
 * `lib/finThreadPolicy.ts` were split to get behind. The DECISION is the part worth testing, and
 * the bug was a decision (prompt on the wrong screen), so it belongs where a test can reach it
 * without a renderer.
 */

/**
 * Should the gate raise the biometric sheet on its own right now?
 *
 * All four must hold, and each rules out a specific way the prompt has appeared where it should
 * not:
 *
 *   - `gated` — there is something to unlock. An already-open section (`unlocked`) or a customer
 *     with no PIN is not gated, and prompting either raises a sheet over a screen that was asking
 *     for nothing.
 *   - `insideSection` — the card section is the CURRENT route. This is the clause that fixes the
 *     reported bug: a gate that is mounted-but-off-screen (the Cards tab behind Home) is locked and
 *     freshly remounted, and without this it would fire the sheet on Home.
 *   - `biometricAvailable` — the device has an enrolled biometric. With none, the PIN pad is the
 *     only route and there is no sheet to raise.
 *   - `!alreadyPromptedThisMount` — one automatic sheet per mounted gate. A customer who cancels
 *     the sheet has chosen the PIN; re-raising it from an effect would make the section impossible
 *     to reach by any route, because the sheet would return the instant it was dismissed. A second
 *     prompt is a deliberate tap on the "Use …" button, never automatic.
 *
 * `alreadyPromptedThisMount` is deliberately per-MOUNT, not per-session: re-entering the section
 * mounts (or re-runs the effect on) a gate whose guard is clear, so a genuine re-entry prompts
 * again — which is the contract. It is only within one continuous mount that the automatic prompt
 * is once-only.
 */
export function shouldAutoPromptBiometric(params: {
  gated: boolean;
  insideSection: boolean;
  biometricAvailable: boolean;
  alreadyPromptedThisMount: boolean;
}): boolean {
  const { gated, insideSection, biometricAvailable, alreadyPromptedThisMount } = params;
  return gated && insideSection && biometricAvailable && !alreadyPromptedThisMount;
}
