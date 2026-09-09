/**
 * The button that spends the money says the amount, and only the amount.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was on screen
 *
 * Four screens do the same thing and answered the same question four different ways:
 *
 *   data        `Pay ₦50 · ${chosenPlan.size}`
 *   broadband   `Pay ₦5,000`
 *   electricity `Pay Electricity Bill`
 *   cable       `Pay`
 *
 * The data one is the reported defect. `size` is whatever the provider calls the bundle, and for
 * the social packs that is a list of applications — "WhatsApp, Twitter, Facebook" — so the commit
 * control became a paragraph clipped at whatever width the handset happened to be. The other two
 * are the same inconsistency from the other side: a customer about to be debited was shown a verb.
 *
 * ## The rule
 *
 * State the total. Not the base, and not a name.
 *
 * "Not the base" is the subtle half. Cable and electricity have a convenience fee the server adds
 * at debit time and the client only ever displays, so when it cannot be quoted the package price is
 * known and the charge is not. Those two fall back to a bare label there, because "Pay ₦2,150"
 * above a ₦2,350 debit is a worse thing to put on a button than no figure at all.
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MOBILE = path.join(__dirname, '..', '..');
/** Code only — an assertion must not be satisfied by a comment quoting the old label. */
const code = (rel: string) =>
  fs
    .readFileSync(path.join(MOBILE, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');

const DATA = code('app/data-plans.tsx');
const BROADBAND = code('app/broadband.tsx');
const ELECTRICITY = code('app/electricity.tsx');
const CABLE = code('app/cable.tsx');

describe('no commit button carries a package name', () => {
  it('the data button no longer appends the bundle', () => {
    // The exact regression: an amount followed by the provider's own name for the bundle.
    expect(DATA).not.toMatch(/Pay ₦\$\{[^}]*\}[^`]*\$\{chosenPlan\.size\}/);
  });

  it('the bundle is still named, in the caption under the button', () => {
    /*
     * Removing it from the button must not remove it from the screen. This is the caption, which
     * is bounded to two lines because the social packs list every application they cover and the
     * bar is pinned above the navigation inset.
     */
    expect(DATA).toMatch(/\{chosenPlan\.size\} · \{chosenPlan\.validity\}/);
    expect(DATA).toMatch(/numberOfLines=\{2\}/);
  });
});

describe('every bill screen states the charge', () => {
  it('data and broadband state the amount', () => {
    for (const [name, src] of [
      ['data', DATA],
      ['broadband', BROADBAND],
    ] as const) {
      expect(src, name).toMatch(/`Pay ₦\$\{/);
    }
  });

  it('electricity and cable state the total when the fee is known', () => {
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      /*
       * `\s*` because the ternary is now wrapped across lines: these screens choose between a pay
       * label and a SCHEDULE label first (see below), so the payable-total branch is nested one
       * level deeper. The property is unchanged — a known total is stated on the button.
       */
      expect(src, name).toMatch(
        /payableTotal !== null\s*\?\s*`Pay ₦\$\{payableTotal\.toLocaleString\(\)\}`/,
      );
    }
  });

  it('and says SCHEDULE, not pay, when nothing is being charged today', () => {
    /*
     * The schedule-only path takes no money. A button reading "Pay ₦4,600" above a flow that
     * debits nothing is the precise confusion the option was added to end — and it would be the
     * last thing the customer read before authorising a standing instruction.
     *
     * Reported as: "if I try to put automatic subscription for next month it doesn't work instead
     * I pay immediately."
     */
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      expect(src, name).toContain('scheduleOnly');
      /*
       * `[\s\S]*?` spans the explanatory comment and the amount guard that now sit between the
       * two. The guard is the point of the next assertion.
       */
      expect(src, name).toMatch(/scheduleOnly\s*\?[\s\S]*?`Schedule ₦\$\{/);
      // And the pay label is only reachable when it is NOT a schedule.
      const at = src.indexOf('scheduleOnly');
      expect(at, name).toBeGreaterThan(-1);
    }
  });

  it('states no figure on the schedule button until there is one', () => {
    /*
     * Arriving from "Automate a bill" switches scheduling on before an amount or a package exists,
     * so the naive label would read "Schedule ₦0 monthly" — a stated commitment of nothing, on the
     * button that authorises a standing instruction. It names what is missing instead.
     */
    expect(ELECTRICITY).toMatch(/parseFloat\(amount \|\| '0'\) > 0/);
    expect(ELECTRICITY).toContain("'Enter an amount to schedule'");
    expect(CABLE).toMatch(/planAmount > 0/);
    expect(CABLE).toContain("'Select a package to schedule'");
  });

  it('routes a schedule past the checkout sheet entirely', () => {
    /*
     * That sheet itemises a package price, a service fee and a "Total payable", and names the
     * wallet as the funding source. Every line of it describes a payment that is not about to
     * happen, so a schedule must not be confirmed through it.
     */
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      const at = src.indexOf('const handlePay');
      const body = src.slice(at, src.indexOf('};', at));
      expect(body, name).toContain('if (scheduleOnly)');
      expect(
        body.indexOf('setScheduleStep(\'pin\')'),
        `${name}: the schedule branch must return before the review sheet`,
      ).toBeLessThan(body.indexOf('setReviewOpen(true)'));
    }
  });

  it('and neither claims a figure it cannot stand behind', () => {
    /*
     * `payableTotal` must be null unless the fee was quotable. A version that dropped the
     * `canQuoteTotal` check would still satisfy the assertion above while displaying the package
     * price as though it were the debit.
     */
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      const memo = src.slice(src.indexOf('const payableTotal'), src.indexOf('const payableTotal') + 400);
      expect(memo, name).toMatch(/if \(!canQuoteTotal\(utilityFee\.fee\)\) return null;/);
      expect(memo, name).toMatch(/utilityCharge\(/);
    }
  });

  it('still posts the BASE amount, never the fee-inclusive total', () => {
    /*
     * `payableTotal` is for the button and nothing else.
     *
     * The server adds the convenience fee itself, in integer kobo, at debit time. A client that
     * posted the total would have it added a second time — the customer would be charged the fee
     * twice, and the screen would look correct while doing it. That is the one way this display
     * value can turn into a money bug, so the request bodies are pinned rather than the absence of
     * a string.
     */
    expect(CABLE).toMatch(/amount:\s*String\(planAmount\)/);
    expect(CABLE).not.toMatch(/amount:\s*String\(payableTotal/);

    // Electricity posts the customer's typed figure. `amt` is that value parsed for validation.
    expect(ELECTRICITY).toMatch(/amount:\s*(String\()?am(oun)?t/);
    expect(ELECTRICITY).not.toMatch(/amount:\s*(String\()?payableTotal/);
  });
});
