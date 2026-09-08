/**
 * Auto-renew has to be wired to the screens, not just correct in the library.
 *
 * ## The defect this file exists for
 *
 * Reported as: "subscription is not connected properly — if I try to put automatic
 * subscription for next month it doesn't work instead I pay immediately."
 *
 * Both halves of that sentence were true, for two different reasons, and every existing test
 * passed throughout:
 *
 *   1. `POST /api/subscriptions` sits behind `requirePinForDebit`, exactly as the bill routes
 *      do. The call was `api.post('/api/subscriptions', payload)` — no `pin`, no
 *      `biometricAuthorization`. `checkPinForDebit` reaches step 4, "a PIN exists but none was
 *      supplied", and answers 400 PIN_REQUIRED. Every time, on every screen. So no customer who
 *      ever switched on "Repeat automatically" received a subscription.
 *
 *   2. The failure was discarded in an empty `catch {}`, on the defensible reasoning that a
 *      failed repeat must not be reported as a failed purchase. That is what turned a 100%
 *      failure rate into something invisible, for as long as it existed.
 *
 *   3. Airtime and data offered the switch at all, and the server refuses those kinds with
 *      KIND_NOT_SCHEDULABLE — so on those two screens the outcome was: money leaves, no
 *      subscription, no message.
 *
 * ## Why these are source-reading assertions
 *
 * The unit tests in autoRenew.test.ts prove `createAutoRenewSubscription` sends a credential
 * and returns a reportable outcome. They cannot prove the SCREENS call it, or that a future
 * edit does not reintroduce a bare `api.post('/api/subscriptions', payload)` next to it. The
 * bug was never in the library — it was in the wiring, which is the part that had no test.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE = path.resolve(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(MOBILE, ...p), 'utf8');

/** The two screens that CAN create a subscription. */
const SCHEDULABLE_SCREENS = ['cable.tsx', 'electricity.tsx'] as const;
/** The two the server refuses to schedule. */
const PAY_AS_YOU_GO_SCREENS = ['airtime.tsx', 'data-plans.tsx'] as const;

describe('the screens that can schedule do it with an authorisation', () => {
  for (const screen of SCHEDULABLE_SCREENS) {
    const src = read('app', screen);

    it(`${screen} goes through createAutoRenewSubscription rather than posting bare`, () => {
      expect(src).toContain('createAutoRenewSubscription({');
      /*
       * The exact shape of the bug: the payload posted on its own, with no credential merged
       * in. `createAutoRenewSubscription` is the only thing that may build that body now.
       */
      expect(
        src,
        'a bare payload post carries no PIN and is refused 400 by requirePinForDebit',
      ).not.toMatch(/api\.post\(\s*'\/api\/subscriptions',\s*payload/);
    });

    it(`${screen} hands the purchase's own PIN to the subscription create`, () => {
      /*
       * `submitPayment(pin?, biometricAuthorization?)` already holds it. The create route wants
       * its own proof — there is no "this session recently proved a PIN" shortcut for it — and
       * a correct PIN verified twice costs nothing from the lockout budget.
       */
      expect(src).toMatch(/createAutoRenew\(pin\)/);
      expect(src).toMatch(/const createAutoRenew = async \(pin\?: string\)/);
    });

    it(`${screen} reports a failed repeat instead of swallowing it`, () => {
      /*
       * The empty catch is the reason this shipped unnoticed. The purchase succeeded, so this
       * cannot be an error screen — but it must not be silence either.
       */
      expect(src).toContain('setAutoRenewError');
      expect(src).toContain('autoRenewError ?');
      const createFn = src.slice(
        src.indexOf('const createAutoRenew = async'),
        src.indexOf('const submitPayment = async'),
      );
      expect(createFn.length).toBeGreaterThan(0);
      expect(
        createFn,
        'every failure path must set something the receipt can show',
      ).not.toMatch(/catch\s*\{\s*(\/\/[^\n]*\n\s*)*\}/);
    });

    it(`${screen} tells the customer WHEN the first automatic payment lands`, () => {
      /*
       * "instead I pay immediately" was a true description of the flow. Auto-renew rides on a
       * purchase being made now, and the repeat starts one interval later. Copy that said only
       * "every month" left a customer believing they had scheduled INSTEAD of paying.
       */
      expect(src).toContain('firstRenewal={describeFirstRenewal(');
    });
  }
});

describe('the screens the server refuses do not offer the switch', () => {
  for (const screen of PAY_AS_YOU_GO_SCREENS) {
    const src = read('app', screen);

    it(`${screen} does not render an auto-renew toggle`, () => {
      /*
       * `SUBSCRIPTION_CREATABLE_KINDS` is ['cable','electricity']. A toggle here posts a kind
       * the create route answers 400 KIND_NOT_SCHEDULABLE for, and the customer has already
       * paid by then. Offering a control that cannot work is worse than not offering it.
       */
      expect(src).not.toContain('<AutoRenewToggle');
      expect(src).not.toContain("from '@/components/AutoRenewToggle'");
    });

    it(`${screen} does not build a subscription payload at all`, () => {
      expect(src).not.toContain('buildAutoRenewPayload');
      expect(src).not.toContain('createAutoRenewSubscription');
    });

    it(`${screen} says why, so the absence is not read as an oversight`, () => {
      // A removed control with no explanation is indistinguishable from a forgotten one.
      expect(src).toContain('KIND_NOT_SCHEDULABLE');
    });
  }
});
