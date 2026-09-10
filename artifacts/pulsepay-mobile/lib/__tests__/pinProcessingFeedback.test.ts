/**
 * After the PIN, the customer must be able to tell that something is happening.
 *
 * ## What happened
 *
 * A customer bought data, typed their PIN, and typed it again — because the screen did not
 * change. Two things combined to cause that, and each on its own would have been survivable:
 *
 *  1. `PinPad` cleared the dots on the fourth digit (`setPin('')` right after `onComplete`),
 *     so the instant the request went out the display showed four EMPTY dots. That is what an
 *     untouched prompt looks like. The app signalled that nothing had been entered.
 *
 *  2. `loading` was used for exactly one thing — `if (loading) return;` at the top of the key
 *     handler. No spinner, no dimming, no text. So the keypad looked tappable and silently
 *     was not.
 *
 * Together: "nothing was entered" plus "your presses do nothing" reads as a frozen app.
 * Retyping the PIN is the correct response to that, and on a slow connection it is how
 * somebody authorises a payment twice.
 *
 * These assertions cover the fix structurally, because the property is about what is rendered
 * and what is disabled during an in-flight request.
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MOBILE = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8');
/** Code only. Assertions must not pass on an explanatory comment that quotes the old bug. */
const code = (rel: string) =>
  read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/*
 * ── WHERE THESE PROPERTIES LIVE NOW ─────────────────────────────────────────────
 *
 * All six assertions below used to read `components/PinPad.tsx`, when that file was a hidden
 * `TextInput` behind four dots with its own completion, clearing and loading logic.
 *
 * It no longer has any of those: it renders `PinKeypad` like every other PIN prompt, on the
 * instruction *"use the keyboard thats on transfer the normal key"* — the eighth report about PIN
 * consistency, and the one that ended the "choosing a PIN is a form field" exemption. See
 * `pinPromptsAreIdentical.test.ts` for the full sequence.
 *
 * The BEHAVIOUR these tests protect is unchanged and still worth pinning, so they follow it to its
 * new home rather than being deleted: the submit delay and the disabled guard are `PinKeypad`'s, and
 * the clearing rule is `hooks/usePinDigits.ts`. Deleting them would have quietly given up three
 * properties that each came from a report.
 */
describe('the PIN boxes survive submission', () => {
  const keypad = code('components/PinKeypad.tsx');
  const hook = code('hooks/usePinDigits.ts');

  it('does not clear the pin at the moment it is handed over', () => {
    /*
     * The exact shape of the bug: clearing the digits inside the completion path. Blanking the
     * boxes as the request goes out makes the prompt indistinguishable from an untouched one,
     * which is what makes a customer retype and authorise twice.
     */
    expect(keypad).not.toMatch(/onComplete\(next\);\s*onChange\(''\)/);
    // The beat before firing, so the fourth box is visibly filled before the screen changes.
    expect(keypad).toMatch(/setTimeout\(\(\) => onComplete\(next\), \d+\)/);
  });

  it('clears only when the PIN was rejected, which is the one time retyping is right', () => {
    /*
     * A transport failure leaves the entered PIN perfectly valid, so the guard is an error AND a
     * completed attempt — not any error at all.
     */
    expect(hook).toMatch(/if \(busy \|\| !error \|\| handledFailure\.current\) return;/);
    expect(hook).toMatch(/setPin\(''\)/);
  });

  it('imports useEffect where the clear-on-rejection actually runs', () => {
    expect(read('hooks/usePinDigits.ts')).toMatch(/import \{[^}]*useEffect/);
  });
});

describe('the keypad is inert while a request is in flight', () => {
  /*
   * "Inert" is a dimmed grid and a guarded handler now, rather than a non-editable field — but the
   * property is the same one, from the same report: while a PIN is being checked, nothing new can
   * be typed.
   */
  const keypad = code('components/PinKeypad.tsx');
  const pad = code('components/PinPad.tsx');

  it('passes the in-flight flag down, so the keys actually go dead', () => {
    // A guard in the keypad is no use if the prompt never tells it a request is in flight.
    expect(pad).toMatch(/disabled=\{loading\}/);
  });

  it('swallows input in the handler, as defence in depth', () => {
    const press = keypad.slice(keypad.indexOf('const press = (key: string)'));
    expect(press).not.toBe('');
    expect(press.slice(0, 120)).toMatch(/if \(disabled\) return;/);
  });

  it('and dims the grid, so it looks as dead as it behaves', () => {
    /*
     * Both halves matter. A keypad that silently ignores presses reads as a hung app — which is
     * the same complaint the second-wrong-PIN dead end produced.
     */
    expect(keypad).toMatch(/disabled && styles\.keypadDisabled/);
  });

  it('draws the shared keypad rather than raising the OS keyboard', () => {
    /*
     * This assertion is inverted from what it was. It read
     * `expect(pad).toMatch(/keyboardType="number-pad"/)` and was labelled "the reported 'PIN format
     * is not standard' fix" — a real instruction, later superseded by the instruction to make every
     * PIN match the transfer prompt. Inverted rather than removed so the reversal is visible here
     * instead of being a silently absent test.
     */
    expect(pad).not.toMatch(/keyboardType/);
    expect(pad).toMatch(/<PinKeypad[\s/>]/);
  });
});

describe('a processing screen is shown, for every PIN flow', () => {
  const stepUp = code('components/PinStepUp.tsx');

  it('PinStepUp renders the overlay when loading', () => {
    /*
     * Mounted here rather than in each screen. All six PIN-authorised flows already render
     * PinStepUp and already pass `loading`, so this gives every one of them the same state and
     * no flow added later can forget it.
     */
    expect(stepUp).toMatch(/<ProcessingOverlay visible=\{!!loading\}/);
  });

  it('tells the customer what is being authorised, not just that something is happening', () => {
    expect(stepUp).toMatch(/<ProcessingOverlay[^>]*summary=\{summary\}/);
  });

  it('every PIN-authorised flow passes loading, so every one gets the overlay', () => {
    /*
     * The four BILL flows are not here, and neither is the bank transfer: airtime, data,
     * cable, electricity and send-external all authorise inside `CheckoutSheet`, which
     * renders its own in-sheet processing state from the same flag rather than mounting
     * `PinStepUp`. They are covered by the assertion below.
     *
     * `send-internal` is the last full-screen step and stays here — it is a different
     * shape of screen (no bank, no name lookup) and has not been moved yet.
     */
    /*
     * `send-internal` used to be here, with the note "the last full-screen step… has not
     * been moved yet". It has been moved: the owner reported that the PulsePay-to-PulsePay
     * PIN screen did not look like the bank transfer's, and it did not — the bank rail
     * reviewed the payment and took the PIN in one sheet while the internal rail pushed a
     * bare full-screen keypad. Both use `CheckoutSheet` now, so send-internal is covered by
     * the in-sheet assertion below and this list is the card flows.
     */
    const flows = ['app/card-detail.tsx'];
    for (const flow of flows) {
      const src = read(flow);
      const at = src.indexOf('<PinStepUp');
      expect(at, `${flow} does not render PinStepUp`).toBeGreaterThan(-1);
      // Within the element's own props, not somewhere else in the file.
      const element = src.slice(at, src.indexOf('/>', at) + 2);
      expect(element, `${flow} does not pass loading to PinStepUp`).toMatch(/loading=/);
    }
  });

  it('every in-sheet bill flow reports its own in-flight state', () => {
    // Same guarantee as the overlay above: while the request is in flight the customer
    // is told so, and the sheet cannot be dismissed out from under it.
    for (const flow of [
      'app/airtime.tsx',
      'app/data-plans.tsx',
      'app/cable.tsx',
      'app/electricity.tsx',
      // The bank transfer joined these: same sheet, same in-sheet PIN and biometrics.
      'app/send-external.tsx',
    ]) {
      const src = code(flow);
      const at = src.indexOf('<CheckoutSheet');
      expect(at, `${flow} does not render CheckoutSheet`).toBeGreaterThan(-1);
      const element = src.slice(at, src.indexOf('/>', at) + 2);
      expect(element, `${flow} does not pass processing`).toMatch(/processing=\{loading\}/);
    }


    const sheet = code('components/CheckoutSheet.tsx');
    // The processing branch, and the dismissal guard that depends on it.
    expect(sheet).toMatch(/processing \?/);
    expect(sheet).toContain('const dismissable = !processing');
  });

  it('every in-sheet bill flow offers biometrics as well as the PIN', () => {
    /*
     * Both halves matter: a scope so the sheet knows what the grant authorises, and a
     * handler so the nonce is actually sent. With only one the sheet silently falls
     * back to keypad-only, which is the failure mode nobody would notice.
     */
    for (const flow of [
      'app/airtime.tsx',
      'app/data-plans.tsx',
      'app/cable.tsx',
      'app/electricity.tsx',
      'app/send-external.tsx',
    ]) {
      const src = code(flow);
      const element = src.slice(src.indexOf('<CheckoutSheet'), src.indexOf('/>', src.indexOf('<CheckoutSheet')) + 2);
      expect(element, `${flow} has no biometricScope`).toMatch(/biometricScope=/);
      expect(element, `${flow} never consumes the grant`).toMatch(/onBiometricAuthorized=/);
    }
  });
});

describe('the overlay does not lie about what can be undone', () => {
  const overlay = code('components/ProcessingOverlay.tsx');

  it('offers no cancel button', () => {
    /*
     * A submitted debit cannot be called back. Between the debit and the confirmation there is
     * a window where the money has left and the outcome is unknown — the window
     * UnconfirmedDebit exists to explain. A cancel button there would be a lie at the worst
     * possible moment.
     */
    expect(overlay).not.toMatch(/Cancel|cancel/);
  });

  it('tells the customer what happens if they leave, without asking them to stay', () => {
    /*
     * This used to assert "keep this screen open". The intent was right — a customer
     * who wanders off mid-flight does not see the outcome — but the premise was not:
     * the debit and the vend complete server-side and the request carries an
     * idempotency key, so leaving cannot lose the payment.
     *
     * So the instruction was asking somebody to hold still for something they cannot
     * affect, which on a payment screen reads as "this might break". The overlay now
     * states the true thing instead. The property still worth pinning is that the
     * overlay SAYS something about leaving — going silent would leave the original
     * "did my payment survive?" question unanswered.
     */
    expect(overlay).toMatch(/continues even if you leave/i);
    // The old instruction must not come back.
    expect(overlay).not.toMatch(/keep this screen open/i);
  });

  it('swallows the Android back button rather than dismissing', () => {
    expect(overlay).toMatch(/onRequestClose=\{\(\) => \{\}\}/);
  });

  it('announces itself to a screen reader', () => {
    expect(overlay).toMatch(/accessibilityLiveRegion="assertive"/);
  });
});


/**
 * A PIN prompt is a modal decision and has to look like one.
 *
 * ## What was wrong
 *
 * Confirming a PIN was presented two different wrong ways. Enabling face unlock
 * rendered `PinPad` as a CARD INLINE IN THE SCROLLVIEW, so a numeric keypad
 * appeared wedged between "Face unlock for payments" and "Where you're signed in",
 * with the sessions list still visible and scrollable underneath and nothing
 * indicating the rest of the screen was inert. It read as a layout accident.
 *
 * The other PIN entries pushed a whole route, which loses sight of the toggle that
 * asked for it.
 */
describe('the transaction PIN is confirmed in a sheet, not inline', () => {
  const security = code('app/security.tsx');
  const sheet = code('components/PinSheet.tsx');

  it('the security screen no longer renders a bare PinPad in its scroll content', () => {
    // The exact shape of the bug: PinPad mounted directly by the screen.
    expect(security).not.toMatch(/<PinPad\b/);
    expect(security).toMatch(/<PinSheet\b/);
  });

  it('the sheet is a real overlay over the current screen', () => {
    expect(sheet).toMatch(/<Modal\b/);
    expect(sheet).toContain('transparent');
    // Anchored to the bottom over a dimmed backdrop, like every other sheet here.
    expect(sheet).toMatch(/justifyContent:\s*'flex-end'/);
    expect(sheet).toMatch(/rgba\(0,0,0,/);
    expect(sheet).toContain('accessibilityViewIsModal');
  });

  it('reuses the shared DRAWN keypad rather than reimplementing one', () => {
    /*
     * This asserted `import { PinPad }`. The intent was right — do not write a second keypad and
     * lose the details it owns (not clearing the dots the instant the fourth digit is handed
     * over, going inert while a request is in flight) — but the component named was wrong for a
     * sheet.
     *
     * `PinPad` raises the OS KEYBOARD. This sheet is anchored to the bottom of the window and the
     * keyboard opens over the bottom of the window, so the keyboard covered the dots, the title
     * and the reason for the request: a customer enabling face unlock was typing a PIN they could
     * not see into a prompt they could no longer read. `KeyboardAvoidingView` cannot rescue it
     * either — the sheet is shorter than an Android keyboard, so translating it up pushes the
     * grabber and the cancel link off the top of the container.
     *
     * So the rule is now stated properly: IN A SHEET, use the shared drawn `PinKeypad`;
     * FULL-SCREEN, use `PinPad`, where the keyboard has room and a real focused input is better
     * for accessibility. Both are shared, so neither path reimplements anything.
     */
    expect(sheet).toMatch(/import \{ PinKeypad \}/);
    expect(sheet, 'PinPad raises the OS keyboard over the sheet').not.toMatch(/<PinPad\b/);

    // And the shared keypad genuinely has no text input, so no keyboard can appear.
    const keypad = code('components/PinKeypad.tsx');
    expect(keypad).toMatch(/export function PinKeypad/);
    expect(keypad).not.toMatch(/TextInput/);
  });

  it('the full-screen PIN step uses the drawn keypad too', () => {
    /*
     * ── This assertion used to say the opposite ──────────────────────────────
     *
     * It read: "the full-screen PIN step still uses the native keyboard … `PinStepUp` fills the
     * screen, the keyboard has room, and a real focused `TextInput` is the accessible choice
     * there — that was a deliberate earlier decision and this keeps it from being 'tidied' into
     * a drawn keypad."
     *
     * A customer disproved it. Send-to-PulsePay is full-screen and goes through `PinStepUp`;
     * Bank Transfer goes through `CheckoutSheet` and therefore `PinKeypad`. The report was that
     * Send-to-PulsePay "is not giving the transfer UI like other banks when you want to type
     * your pin" — and it was right about both halves: it did not look like a bank, and it did
     * not look like the other transfer screen in the same app.
     *
     * The "keyboard has room" premise fails exactly where it was invoked. On the reported device
     * the system keyboard took ~45% of the screen to collect four digits, leaving a void between
     * the "Send ₦2,000.00 to …" summary and the keys. And it put a clipboard button — with
     * clipboard HISTORY on Samsung — a mic and an emoji picker directly beside a secret that
     * authorises a debit.
     *
     * The accessibility premise fails too: no password manager fills a 4-digit transaction PIN,
     * and `PinKeypad` carries `accessibilityRole="button"` and a label on every key.
     *
     * So the rule is now: any PIN that authorises MONEY uses the drawn keypad, in a sheet or
     * full-screen. `PinPad` remains correct for SETTING a PIN and for genuinely text-like
     * surfaces — the assertion below pins that, so this is not over-applied in the other
     * direction.
     */
    const stepUp = code('components/PinStepUp.tsx');
    /*
     * Matched on the RENDER rather than the import line, which now also brings in `PinPromptHeader` —
     * the header row that was inlined in two components until they were consolidated. Asserting the
     * exact import statement made this test fail on a change that strengthened the very property it
     * exists to protect.
     */
    expect(stepUp).toMatch(/<PinKeypad/);
    expect(stepUp, 'the OS keyboard does not belong beside a transaction PIN').not.toMatch(/<PinPad\b/);
  });

  it('PinPad is still used where a PIN is SET, not spent', () => {
    /*
     * The counterpart, so the change above is not over-applied. Setting a PIN, unlocking with
     * one, and the vault surfaces are text-entry moments on full screens where a real focused
     * input is the right control — and `PinPad` is still shared, so none of them reimplements
     * anything.
     */
    for (const screen of ['app/(auth)/pin-setup.tsx', 'app/security.tsx']) {
      expect(code(screen), `${screen} should still use PinPad`).toMatch(/PinPad/);
    }
  });

  it('can be dismissed the two ways people try', () => {
    // Backdrop tap and Android back. Nothing has been sent at this point, so unlike
    // the processing overlay a dismissal here is safe.
    expect(sheet).toMatch(/onPress=\{onDismiss\}/);
    expect(sheet).toMatch(/onRequestClose=\{onDismiss\}/);
  });

  it('cannot be cancelled out from under an in-flight request', () => {
    // Dismissing mid-submit would hide the outcome of a PIN that is already being
    // checked, and a second attempt would spend another try.
    expect(sheet).toMatch(/disabled=\{loading\}/);
  });

  it('keeps the never-ask-for-your-PIN warning where the PIN is typed', () => {
    // The one place it is worth saying, because it is the moment somebody is being
    // socially engineered into typing it somewhere else.
    expect(sheet).toMatch(/never ask for your PIN/i);
  });
});
