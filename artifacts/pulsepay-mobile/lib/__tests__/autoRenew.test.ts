import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_RENEW_FREQUENCIES,
  AUTO_RENEW_SCHEDULABLE_KINDS,
  buildAutoRenewPayload,
  cadencePhrase,
  cadenceShort,
  createAutoRenewSubscription,
  describeDate,
  describeFirstRenewal,
  firstRenewalDate,
} from '../autoRenew';

describe('firstRenewalDate', () => {
  it('is one interval after the purchase, not today', () => {
    /*
     * The first cycle IS the purchase the customer just made. A due date of today would have
     * the biller charge them again within the fifteen-minute window of its next pass.
     */
    const bought = new Date('2026-03-10T09:00:00Z');
    expect(firstRenewalDate(bought, 'weekly').toISOString().slice(0, 10)).toBe('2026-03-17');
    expect(firstRenewalDate(bought, 'monthly').toISOString().slice(0, 10)).toBe('2026-04-10');
  });

  it('clamps a month-end date instead of skipping a month', () => {
    /*
     * The bug this exists to prevent. `setMonth(+1)` on 31 January overflows a 28-day
     * February and lands on 2 or 3 March — so a customer who buys on the 31st would skip
     * February's renewal entirely and then drift a few days later every month after.
     */
    expect(firstRenewalDate(new Date('2026-01-31T09:00:00Z'), 'monthly').toISOString().slice(0, 10))
      .toBe('2026-02-28');
    // A leap year gets the 29th.
    expect(firstRenewalDate(new Date('2028-01-31T09:00:00Z'), 'monthly').toISOString().slice(0, 10))
      .toBe('2028-02-29');
    // 31 March → 30 April, not 1 May.
    expect(firstRenewalDate(new Date('2026-03-31T09:00:00Z'), 'monthly').toISOString().slice(0, 10))
      .toBe('2026-04-30');
  });

  it('does not mutate the date it was given', () => {
    // It is the purchase timestamp, and the caller uses it again for the receipt.
    const bought = new Date('2026-03-10T09:00:00Z');
    firstRenewalDate(bought, 'monthly');
    expect(bought.toISOString()).toBe('2026-03-10T09:00:00.000Z');
  });
});

describe('describeFirstRenewal', () => {
  /*
   * The toggle has to NAME the date, because the report was "if I try to put automatic
   * subscription for next month it doesn't work instead I pay immediately". The payment on the
   * bill screen genuinely is taken today; the repeat starts one interval later. Copy that said
   * only "every month" left those two payments indistinguishable.
   */
  it('names the date the first automatic payment lands', () => {
    expect(describeFirstRenewal(new Date('2026-03-10T09:00:00Z'), 'monthly')).toBe('10 April');
    expect(describeFirstRenewal(new Date('2026-03-10T09:00:00Z'), 'weekly')).toBe('17 March');
  });

  it('reads the date in Lagos time, not the runtime default', () => {
    /*
     * 23:30 UTC on 9 March is already 00:30 on the 10th in Lagos (UTC+1). Rendered in UTC the
     * renewal would be shown as 9 April — a date one day off, on the one figure a customer
     * checks against their own calendar.
     */
    expect(describeFirstRenewal(new Date('2026-03-09T23:30:00Z'), 'monthly')).toBe('10 April');
  });
});

describe('buildAutoRenewPayload', () => {
  const base = {
    billerKind: 'electricity' as const,
    name: 'Eko prepaid',
    amount: 1000,
    frequency: 'monthly' as const,
    params: { provider: 'eko', meterNumber: '04123456789', meterType: 'prepaid' },
    purchasedAt: new Date('2026-03-10T09:00:00Z'),
  };

  it('produces exactly what the create route accepts', () => {
    const p = buildAutoRenewPayload(base)!;
    expect(p).toBeTruthy();
    // The route's regex is ^\d+(\.\d{1,2})?$ — a bare number would be rejected.
    expect(p.amount).toBe('1000.00');
    expect(p.amount).toMatch(/^\d+(\.\d{1,2})?$/);
    expect(p.frequency).toBe('monthly');
    expect(p.billerKind).toBe('electricity');
    expect(p.billerParams).toEqual({
      provider: 'eko',
      meterNumber: '04123456789',
      meterType: 'prepaid',
    });
    expect(p.nextPaymentDate.slice(0, 10)).toBe('2026-04-10');
  });

  it('drops empty parameters rather than sending them', () => {
    /*
     * The server treats a blank string as present-but-unusable and refuses the whole target,
     * so posting `{ planId: "" }` fails in a way that reads as a bug rather than as a missing
     * selection.
     */
    const p = buildAutoRenewPayload({
      ...base,
      params: { ...base.params, planId: '', itemId: '   ' },
    })!;
    expect(p.billerParams).not.toHaveProperty('planId');
    expect(p.billerParams).not.toHaveProperty('itemId');
  });

  it('refuses rather than posting a request the server will reject', () => {
    // No amount.
    expect(buildAutoRenewPayload({ ...base, amount: 0 })).toBeNull();
    expect(buildAutoRenewPayload({ ...base, amount: -5 })).toBeNull();
    expect(buildAutoRenewPayload({ ...base, amount: NaN })).toBeNull();
    // No name.
    expect(buildAutoRenewPayload({ ...base, name: '   ' })).toBeNull();
  });

  it('offers exactly the kinds the server will SCHEDULE', () => {
    /*
     * Mirrors `SUBSCRIPTION_CREATABLE_KINDS` in api-server/src/subscriptions/billerTarget.ts.
     *
     * Airtime and data are absent on purpose, and their absence is now load-bearing rather
     * than advisory: the bill screens offered a "Repeat automatically" switch for both, posted
     * `billerKind: 'airtime' | 'data'`, and the create route answered 400 KIND_NOT_SCHEDULABLE
     * into an empty catch. The customer paid, was told nothing, and got no subscription.
     */
    expect([...AUTO_RENEW_SCHEDULABLE_KINDS]).toEqual(['cable', 'electricity']);
  });

  it('refuses a kind the server cannot schedule, instead of posting a doomed request', () => {
    // Cast: the type already forbids this. The guard is for JS callers and future widening.
    for (const kind of ['airtime', 'data', 'betting', '']) {
      expect(
        buildAutoRenewPayload({ ...base, billerKind: kind as 'cable' }),
        kind,
      ).toBeNull();
    }
  });

  it('requires the parameters each biller genuinely needs', () => {
    /*
     * A subscription accepted with a missing parameter would be created, then suspend itself
     * on its first automated cycle with an error the customer never asked for. Cheaper to
     * refuse here.
     */
    // Cable needs provider + bouquet + smartcard.
    expect(
      buildAutoRenewPayload({
        ...base,
        billerKind: 'cable',
        params: { provider: 'dstv', smartcardNumber: '1234567890' },
      }),
    ).toBeNull();
    expect(
      buildAutoRenewPayload({
        ...base,
        billerKind: 'cable',
        params: { provider: 'dstv', planName: 'compact', smartcardNumber: '1234567890' },
      }),
    ).toBeTruthy();

    // Electricity needs the meter type, because prepaid and postpaid are different products.
    expect(
      buildAutoRenewPayload({
        ...base,
        billerKind: 'electricity',
        params: { provider: 'eko', meterNumber: '04123456789' },
      }),
    ).toBeNull();
  });

  it('caps the name at the length the route allows', () => {
    const p = buildAutoRenewPayload({ ...base, name: 'x'.repeat(300) })!;
    expect(p.name.length).toBe(120);
  });

  it('handles a kobo amount without losing precision', () => {
    expect(buildAutoRenewPayload({ ...base, amount: 1500.5 })!.amount).toBe('1500.50');
    expect(buildAutoRenewPayload({ ...base, amount: 999.99 })!.amount).toBe('999.99');
  });
});

/* ── The authorisation the create route was never given ────────────────────────── */

describe('createAutoRenewSubscription', () => {
  const payload = buildAutoRenewPayload({
    billerKind: 'electricity',
    name: 'Eko prepaid',
    amount: 5000,
    frequency: 'monthly',
    params: { provider: 'eko', meterNumber: '04123456789', meterType: 'prepaid' },
    purchasedAt: new Date('2026-03-10T09:00:00Z'),
  })!;

  it('sends the PIN, because the create route is behind requirePinForDebit', () => {
    /*
     * THE BUG. `POST /api/subscriptions` runs `requirePinForDebit`, and the call was
     *
     *     api.post('/api/subscriptions', payload)
     *
     * with no `pin` and no `biometricAuthorization`. `checkPinForDebit` reaches step 4 — "a PIN
     * exists but none was supplied" — and answers 400 PIN_REQUIRED. Every time, on every
     * screen. The empty `catch {}` at the call site meant a 100% failure rate was invisible,
     * which is the whole of "subscription is not connected properly".
     */
    const post = vi.fn().mockResolvedValue({});
    const mintGrant = vi.fn();

    return createAutoRenewSubscription({ payload, pin: '1234', mintGrant, post }).then((r) => {
      expect(r).toEqual({ ok: true });
      expect(post).toHaveBeenCalledTimes(1);
      const body = post.mock.calls[0][0];
      expect(body.pin, 'the create route refuses a request with no PIN').toBe('1234');
      // The whole payload still goes with it.
      expect(body.billerKind).toBe('electricity');
      expect(body.nextPaymentDate).toBe(payload.nextPaymentDate);
      // No OS prompt when a PIN is available.
      expect(mintGrant).not.toHaveBeenCalled();
    });
  });

  it('mints a FRESH biometric grant, because the purchase burned the first one', async () => {
    /*
     * A grant is single-use — `consumeTxnBiometricGrant` destroys it on presentation, correct
     * or not. So the nonce that authorised the purchase cannot authorise the mandate, and
     * re-presenting it would fail exactly as sending nothing did.
     */
    const post = vi.fn().mockResolvedValue({});
    const mintGrant = vi.fn().mockResolvedValue('fresh-nonce');

    const r = await createAutoRenewSubscription({ payload, mintGrant, post });
    expect(r).toEqual({ ok: true });
    expect(post.mock.calls[0][0].biometricAuthorization).toBe('fresh-nonce');
    expect(post.mock.calls[0][0].pin).toBeUndefined();
  });

  it('uses a grant that has NOT been spent, without raising a second prompt', async () => {
    /*
     * The schedule-only path. Nothing was purchased, so the nonce the customer just produced is
     * still live and must be passed straight through — minting a second one would raise a
     * pointless Face ID prompt immediately after the first.
     *
     * This is the difference between the two flows: on the purchase path the grant died with the
     * debit, so it has to be replaced. Here it has not been used at all.
     */
    const post = vi.fn().mockResolvedValue({});
    const mintGrant = vi.fn();

    const r = await createAutoRenewSubscription({
      payload,
      biometricAuthorization: 'unspent-nonce',
      mintGrant,
      post,
    });
    expect(r).toEqual({ ok: true });
    expect(post.mock.calls[0][0].biometricAuthorization).toBe('unspent-nonce');
    expect(mintGrant, 'the nonce is live; there is nothing to re-mint').not.toHaveBeenCalled();
  });

  it('schedules for the future, so the server bills nothing today', async () => {
    /*
     * The whole point of the option. The create route computes
     * `startsNow = nextPaymentDate <= Date.now()` and only bills the first cycle when that holds —
     * so a future date is what makes "set it up and charge me next month" work, and it is the
     * client that has to send one.
     *
     * Reported as: "if I try to put automatic subscription for next month it doesn't work instead I
     * pay immediately."
     */
    /*
     * Built from NOW rather than from the shared fixture, because the date is the property under
     * test: the fixture is anchored to a fixed past instant so its other assertions stay stable.
     */
    const live = buildAutoRenewPayload({
      billerKind: 'electricity',
      name: 'Eko prepaid',
      amount: 5000,
      frequency: 'monthly',
      params: { provider: 'eko', meterNumber: '04123456789', meterType: 'prepaid' },
    })!;
    const post = vi.fn().mockResolvedValue({});
    await createAutoRenewSubscription({
      payload: live,
      pin: '1234',
      mintGrant: vi.fn(),
      post,
    });
    const sent = new Date(post.mock.calls[0][0].nextPaymentDate as string).getTime();
    expect(sent).toBeGreaterThan(Date.now());
    // And it carries no field that could ask for an immediate charge.
    expect(post.mock.calls[0][0]).not.toHaveProperty('chargeNow');
    expect(post.mock.calls[0][0]).not.toHaveProperty('immediate');
  });

  it('binds the grant to the amount the request actually carries', async () => {
    /*
     * The server re-checks it: a grant minted for one figure does not authorise another. Asked
     * for with a re-derived or rounded total, the comparison would fail on a perfectly
     * legitimate mandate.
     */
    const mintGrant = vi.fn().mockResolvedValue('n');
    await createAutoRenewSubscription({
      payload,
      mintGrant,
      post: vi.fn().mockResolvedValue({}),
    });
    expect(mintGrant).toHaveBeenCalledWith(5000, expect.any(String));
    // Named for the standing permission, not for the payment already made.
    expect(mintGrant.mock.calls[0][1]).toMatch(/repeat/i);
  });

  it('reports a cancelled biometric prompt instead of failing silently', async () => {
    const post = vi.fn();
    const r = await createAutoRenewSubscription({
      payload,
      mintGrant: vi.fn().mockResolvedValue(null),
      post,
    });
    expect(r.ok).toBe(false);
    // Nothing was sent, so nothing can have half-happened.
    expect(post).not.toHaveBeenCalled();
    // And the customer is told the purchase stands.
    expect((r as { reason: string }).reason).toMatch(/payment went through/i);
  });

  it('never throws, and always says why — the purchase has already succeeded', async () => {
    /*
     * Both halves matter. Throwing would report a failed repeat as a failed purchase, which is
     * why the original `catch {}` was written. Returning nothing was the other extreme: it hid
     * the defect for as long as it existed. An outcome the caller can SHOW is the fix.
     */
    const r = await createAutoRenewSubscription({
      payload,
      pin: '1234',
      mintGrant: vi.fn(),
      post: vi.fn().mockRejectedValue(new Error('400 PIN_REQUIRED')),
    });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toBeTruthy();
    expect((r as { reason: string }).reason).toMatch(/payment went through/i);
  });
});


/* ── Intervals between a week and a month, and a date the customer chooses ────── */

describe('the intervals a bill actually falls on', () => {
  /*
   * Reported as: "why did you compulsory make subscription just a month, some people may want to set
   * a few days before their current expires, weeks like 2 week 3 week."
   *
   * Nothing forced monthly. The server's `advanceDueDate` handled daily/weekly/monthly/yearly, the
   * API contract allowed weekly/monthly/yearly, and the app offered weekly/monthly — so each layer
   * was narrower than the one beneath it and the two intervals customers asked for existed nowhere.
   */
  it('offers four, shortest to longest', () => {
    expect([...AUTO_RENEW_FREQUENCIES]).toEqual(['weekly', 'every_2_weeks', 'every_3_weeks', 'monthly']);
  });

  it('advances a day-based interval by whole days, with no month drift', () => {
    /*
     * "Every two weeks" means fourteen days to the person who chose it — 26 charges a year, always on
     * the same weekday. Implementing it as half a month would drift the weekday and produce 24, which
     * is a different commitment from the one they agreed to.
     */
    const from = new Date('2026-03-10T09:00:00Z');
    expect(firstRenewalDate(from, 'every_2_weeks').toISOString().slice(0, 10)).toBe('2026-03-24');
    expect(firstRenewalDate(from, 'every_3_weeks').toISOString().slice(0, 10)).toBe('2026-03-31');
  });

  it('rolls a day-based interval over a month end without clamping', () => {
    // `setDate` past the end of the month rolls over correctly; only the monthly case needs clamping.
    expect(firstRenewalDate(new Date('2026-01-25T09:00:00Z'), 'every_2_weeks').toISOString().slice(0, 10))
      .toBe('2026-02-08');
    expect(firstRenewalDate(new Date('2026-02-20T09:00:00Z'), 'every_3_weeks').toISOString().slice(0, 10))
      .toBe('2026-03-13');
  });

  it('describes each one in words, from one place', () => {
    /*
     * One function rather than a ternary per screen. A ternary that knew only weekly and monthly is
     * exactly how "every 2 weeks" rendered as "every month" on the button that authorises the debit.
     */
    expect(cadencePhrase('weekly')).toBe('every week');
    expect(cadencePhrase('every_2_weeks')).toBe('every 2 weeks');
    expect(cadencePhrase('every_3_weeks')).toBe('every 3 weeks');
    expect(cadencePhrase('monthly')).toBe('every month');

    expect(cadenceShort('weekly')).toBe('weekly');
    expect(cadenceShort('every_2_weeks')).toBe('every 2 weeks');
    expect(cadenceShort('monthly')).toBe('monthly');
  });
});

describe('a first payment date the customer chooses', () => {
  const base = {
    billerKind: 'cable' as const,
    name: 'DStv Padi',
    amount: 4400,
    frequency: 'monthly' as const,
    params: { provider: 'DSTV', planName: 'padi', smartcardNumber: '1234567890' },
    purchasedAt: new Date('2026-03-10T09:00:00Z'),
  };

  it('overrides the computed date', () => {
    /*
     * The commonest reason to schedule a bill: the current subscription expires on a particular day
     * and the money should move shortly before it. Neither "today" nor "one interval from today" is
     * that day, and the server has ALWAYS accepted a free nextPaymentDate — only the client insisted
     * on computing it.
     */
    const chosen = new Date('2026-10-09T00:00:00Z');
    const p = buildAutoRenewPayload({ ...base, firstPaymentAt: chosen })!;
    expect(p.nextPaymentDate).toBe(chosen.toISOString());
  });

  it('falls back to the computed date when none is chosen', () => {
    // Keeps every existing caller behaving exactly as before, which is what makes the picker additive.
    const p = buildAutoRenewPayload({ ...base, firstPaymentAt: null })!;
    expect(p.nextPaymentDate.slice(0, 10)).toBe('2026-04-10');
    expect(buildAutoRenewPayload(base)!.nextPaymentDate.slice(0, 10)).toBe('2026-04-10');
  });

  it('still refuses a payload that cannot describe a renewal', () => {
    // A chosen date does not rescue a missing amount or biller parameter.
    expect(buildAutoRenewPayload({ ...base, amount: 0, firstPaymentAt: new Date() })).toBeNull();
  });

  it('formats a chosen date in Lagos time', () => {
    /*
     * 23:30 UTC on 8 October is already 00:30 on the 9th in Lagos. Rendered in UTC the customer would
     * be told the 8th for a payment scheduled on the 9th — a date one day off, on the one figure they
     * check against their own calendar.
     */
    expect(describeDate(new Date('2026-10-08T23:30:00Z'))).toBe('9 October');
    expect(describeDate(new Date('2026-10-09T12:00:00Z'))).toBe('9 October');
  });
});
