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


/* ── Scheduling without paying today ──────────────────────────────────────────── */

describe('a subscription can be set up without a payment today', () => {
  /*
   * The gap this closes, reported twice:
   *
   *   "if I try to put automatic subscription for next month it doesn't work instead I pay
   *    immediately"
   *
   * Both halves were true. Auto-renew rode on a purchase, so the pay button was the mandatory
   * carrier for the mandate — the Subscriptions sheet even instructed customers to "switch on
   * auto-renew before you pay". There was no way to express "start next month", and the screenshot
   * that came back was a checkout sheet whose only action was "Confirm & Pay ₦4,600".
   *
   * Nothing on the server had to change: the create route already bills the first cycle only when
   * `nextPaymentDate <= now`, so a future-dated mandate has always touched no money. The app simply
   * never offered a way to ask for one.
   */
  for (const screen of SCHEDULABLE_SCREENS) {
    const src = read('app', screen);

    it(`${screen} offers a first-payment choice`, () => {
      expect(src).toContain('onStartModeChange={setAutoRenewStart}');
      /*
       * The default follows the ENTRY POINT, which is the fix for the second report.
       *
       * Reached the ordinary way (Services → Cable TV) it stays 'now', so nothing changes
       * underneath somebody who came to pay a bill. Reached from "Automate a bill" it is 'later',
       * because tapping a row in a sheet titled "Pick what you want paid on repeat" has already
       * said so — and making them find a switch to repeat it is how the journey ended in a
       * checkout sheet whose only action was "Confirm & Pay".
       */
      expect(src).toMatch(/useState<AutoRenewStartMode>\(\s*(\/\/[^\n]*\n\s*)?automate \? 'later' : 'now',?\s*\)/);
      expect(src).toContain('useState(automate)');
    });

    it(`${screen} applies the intent on ARRIVAL, not only on first mount`, () => {
      /*
       * The reason the intent appeared to do nothing after it was added.
       *
       * `useState(automate)` reads its initial value exactly once. This screen can already be
       * mounted — a customer who opened Cable TV earlier in the session, then went to Subscriptions
       * and tapped "Cable TV", was handed back the instance they already had, with its state captured
       * from a visit that carried no intent. The button still said "Pay" and the checkout sheet still
       * opened.
       *
       * So the param is also applied in an effect, keyed on the raw param — whose value changes on
       * every navigation — rather than on the derived boolean, which would not change between two
       * automate arrivals and so would not re-run.
       */
      const at = src.indexOf('if (!automateParam) return;');
      expect(at, 'the intent must be applied in an effect, not only seeded into useState').toBeGreaterThan(-1);
      const effect = src.slice(at, src.indexOf('}, [', at) + 40);
      expect(effect).toContain('setAutoRenew(true)');
      expect(effect).toContain("setAutoRenewStart('later')");
      expect(effect, 'keyed on the raw param so each arrival re-runs it').toContain('}, [automateParam]);');
    });

    it(`${screen} treats any non-empty automate value as the intent`, () => {
      /*
       * The pushed value is a timestamp, not '1', so that two consecutive arrivals differ. A screen
       * still comparing against '1' would ignore it entirely.
       */
      expect(src).not.toContain("automateParam === '1'");
      expect(src).toContain("typeof automateParam === 'string' && automateParam.length > 0");
    });

    it(`${screen} says why it is open when the customer came to automate`, () => {
      /*
       * Stated at the top, before anything can be tapped. The auto-renew switch is further down the
       * form and hidden until there is something to repeat, so without this the screen gave no sign
       * of the thing the customer had just asked for while presenting "Pay" as the primary action.
       */
      expect(src).toContain('automateBanner');
      expect(src).toContain('Setting up a repeat payment');
      expect(src).toContain('Nothing is charged today');
    });

    it(`${screen} takes no money on the schedule path`, () => {
      /*
       * The decisive assertion. `submitSchedule` must contain exactly one request — the mandate —
       * and none of the purchase routes. A schedule that also called the bill route would be the
       * original bug with extra steps.
       */
      const at = src.indexOf('const submitSchedule = async');
      expect(at, 'the schedule submit must exist').toBeGreaterThan(-1);
      const body = src.slice(at, src.indexOf('const submitPayment = async', at));

      expect(body).toContain("api.post('/api/subscriptions'");
      expect(body, 'scheduling must not buy anything').not.toMatch(
        /api\.post<[^>]*>\('\/api\/(cable|electricity|airtime|data)/,
      );
      expect(body).not.toContain('/pay');
      expect(body).not.toContain('describePurchaseOutcome');
      expect(body).not.toContain('setReceiptTx');
    });

    it(`${screen} passes the unspent grant through instead of minting a second one`, () => {
      // Nothing consumed it — there was no debit — so a fresh prompt would be gratuitous.
      const at = src.indexOf('const submitSchedule = async');
      const body = src.slice(at, src.indexOf('const submitPayment = async', at));
      expect(body).toContain('biometricAuthorization,');
    });

    it(`${screen} confirms with ScheduleResult, not a purchase receipt`, () => {
      /*
       * `PurchaseResult` reports what happened to a payment. Here there is no vend, no provider
       * verdict, no token and no ledger row — every field would be empty or untrue, and the amount
       * would have to be stated as ₦0, which reads as a failed payment rather than a booked
       * arrangement.
       */
      expect(src).toContain('<ScheduleResult');
      expect(src).toContain("scheduleStep === 'done'");
    });

    it(`${screen} shows a failed schedule on the PIN step, since nothing was charged`, () => {
      /*
       * Different from the purchase path on purpose. There, a completed payment has to be
       * protected from being reported as a failure. Here nothing happened, so the honest thing is
       * to keep the customer where they are and let them retry.
       */
      const at = src.indexOf('const submitSchedule = async');
      const body = src.slice(at, src.indexOf('const submitPayment = async', at));
      expect(body).toContain('setScheduleError(result.reason)');
      expect(body).not.toMatch(/catch\s*\{\s*\}/);
    });
  }
});
