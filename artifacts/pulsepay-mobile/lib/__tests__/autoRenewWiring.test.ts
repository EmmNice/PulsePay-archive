import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE = path.resolve(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(MOBILE, ...p), 'utf8');

const SCHEDULABLE_SCREENS = ['cable.tsx', 'electricity.tsx'] as const;
const PAY_AS_YOU_GO_SCREENS = ['airtime.tsx', 'data-plans.tsx'] as const;

describe('the screens that can schedule do it with an authorisation', () => {
  for (const screen of SCHEDULABLE_SCREENS) {
    const src = read('app', screen);

    it(`${screen} goes through createAutoRenewSubscription rather than posting bare`, () => {
      expect(src).toContain('createAutoRenewSubscription({');
      expect(
        src,
        'a bare payload post carries no PIN and is refused 400 by requirePinForDebit',
      ).not.toMatch(/api\.post\(\s*'\/api\/subscriptions',\s*payload/);
    });

    it(`${screen} hands the purchase's own PIN to the subscription create`, () => {
      expect(src).toMatch(/createAutoRenew\(pin\)/);
      expect(src).toMatch(/const createAutoRenew = async \(pin\?: string\)/);
    });

    it(`${screen} reports a failed repeat instead of swallowing it`, () => {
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
      expect(src).toContain('firstRenewal={describeFirstRenewal(');
    });
  }
});

describe('the screens the server refuses do not offer the switch', () => {
  for (const screen of PAY_AS_YOU_GO_SCREENS) {
    const src = read('app', screen);

    it(`${screen} does not render an auto-renew toggle`, () => {
      expect(src).not.toContain('<AutoRenewToggle');
      expect(src).not.toContain("from '@/components/AutoRenewToggle'");
    });

    it(`${screen} does not build a subscription payload at all`, () => {
      expect(src).not.toContain('buildAutoRenewPayload');
      expect(src).not.toContain('createAutoRenewSubscription');
    });

    it(`${screen} says why, so the absence is not read as an oversight`, () => {
      expect(src).toContain('KIND_NOT_SCHEDULABLE');
    });
  }
});

describe('a subscription can be set up without a payment today', () => {
  for (const screen of SCHEDULABLE_SCREENS) {
    const src = read('app', screen);

    it(`${screen} offers a first-payment choice`, () => {
      expect(src).toContain('onStartModeChange={setAutoRenewStart}');
      expect(src).toMatch(/useState<AutoRenewStartMode>\(\s*(\/\/[^\n]*\n\s*)?automate \? 'later' : 'now',?\s*\)/);
      expect(src).toContain('useState(automate)');
    });

    it(`${screen} applies the intent on ARRIVAL, not only on first mount`, () => {
      const at = src.indexOf('if (!automateParam) return;');
      expect(at, 'the intent must be applied in an effect, not only seeded into useState').toBeGreaterThan(-1);
      const effect = src.slice(at, src.indexOf('}, [', at) + 40);
      expect(effect).toContain('setAutoRenew(true)');
      expect(effect).toContain("setAutoRenewStart('later')");
      expect(effect, 'keyed on the raw param so each arrival re-runs it').toContain('}, [automateParam]);');
    });

    it(`${screen} treats any non-empty automate value as the intent`, () => {
      expect(src).not.toContain("automateParam === '1'");
      expect(src).toContain("typeof automateParam === 'string' && automateParam.length > 0");
    });

    it(`${screen} says why it is open when the customer came to automate`, () => {
      expect(src).toContain('automateBanner');
      expect(src).toContain('Setting up a repeat payment');
      expect(src).toContain('Nothing is charged today');
    });

    it(`${screen} takes no money on the schedule path`, () => {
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
      const at = src.indexOf('const submitSchedule = async');
      const body = src.slice(at, src.indexOf('const submitPayment = async', at));
      expect(body).toContain('biometricAuthorization,');
    });

    it(`${screen} confirms with ScheduleResult, not a purchase receipt`, () => {
      expect(src).toContain('<ScheduleResult');
      expect(src).toContain("scheduleStep === 'done'");
    });

    it(`${screen} shows a failed schedule on the PIN step, since nothing was charged`, () => {
      const at = src.indexOf('const submitSchedule = async');
      const body = src.slice(at, src.indexOf('const submitPayment = async', at));
      expect(body).toContain('setScheduleError(result.reason)');
      expect(body).not.toMatch(/catch\s*\{\s*\}/);
    });
  }
});
