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

describe('the PIN dots survive submission', () => {
  const pad = code('components/PinPad.tsx');

  it('does not clear the pin at the moment it is handed over', () => {
    // The exact shape of the bug: setPin('') inside the completion path.
    expect(pad).not.toMatch(/onComplete\(next\);\s*setPin\(''\)/);
    expect(pad).toMatch(/setTimeout\(\(\) => onComplete\(next\), 100\)/);
  });

  it('clears only when the PIN was rejected, which is the one time retyping is right', () => {
    expect(pad).toMatch(/useEffect\(\(\) => \{\s*if \(error\) setPin\(''\);/);
  });

  it('still imports useEffect, so the clear-on-error actually runs', () => {
    expect(read('components/PinPad.tsx')).toMatch(/import React, \{[^}]*useEffect/);
  });
});

describe('the keypad looks as inert as it behaves', () => {
  const pad = code('components/PinPad.tsx');

  it('disables the touchable, not just the handler', () => {
    // It was already inert via an early return. Looking live while being inert is what made
    // the app feel frozen rather than busy.
    expect(pad).toMatch(/disabled=\{loading\}/);
  });

  it('dims the keys while a request is in flight', () => {
    expect(pad).toMatch(/loading \? styles\.keyDisabled : null/);
    expect(pad).toMatch(/keyDisabled:\s*\{[^}]*opacity/);
  });

  it('still swallows presses, as defence in depth', () => {
    expect(pad).toMatch(/if \(loading\) return;/);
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
    const flows = [
      'app/airtime.tsx',
      'app/data-plans.tsx',
      'app/electricity.tsx',
      'app/cable.tsx',
      'app/send-external.tsx',
      'app/send-internal.tsx',
    ];
    for (const flow of flows) {
      const src = read(flow);
      const at = src.indexOf('<PinStepUp');
      expect(at, `${flow} does not render PinStepUp`).toBeGreaterThan(-1);
      // Within the element's own props, not somewhere else in the file.
      const element = src.slice(at, src.indexOf('/>', at) + 2);
      expect(element, `${flow} does not pass loading to PinStepUp`).toMatch(/loading=/);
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

  it('asks the customer to stay on the screen', () => {
    // Leaving mid-flight is what produces a debit with no visible outcome, and this is the
    // only moment it can be prevented.
    expect(overlay).toMatch(/keep this screen open/i);
  });

  it('swallows the Android back button rather than dismissing', () => {
    expect(overlay).toMatch(/onRequestClose=\{\(\) => \{\}\}/);
  });

  it('announces itself to a screen reader', () => {
    expect(overlay).toMatch(/accessibilityLiveRegion="assertive"/);
  });
});
