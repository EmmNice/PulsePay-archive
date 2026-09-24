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
    const bought = new Date('2026-03-10T09:00:00Z');
    expect(firstRenewalDate(bought, 'weekly').toISOString().slice(0, 10)).toBe('2026-03-17');
    expect(firstRenewalDate(bought, 'monthly').toISOString().slice(0, 10)).toBe('2026-04-10');
  });

  it('clamps a month-end date instead of skipping a month', () => {
    expect(firstRenewalDate(new Date('2026-01-31T09:00:00Z'), 'monthly').toISOString().slice(0, 10))
      .toBe('2026-02-28');
    expect(firstRenewalDate(new Date('2028-01-31T09:00:00Z'), 'monthly').toISOString().slice(0, 10))
      .toBe('2028-02-29');
    expect(firstRenewalDate(new Date('2026-03-31T09:00:00Z'), 'monthly').toISOString().slice(0, 10))
      .toBe('2026-04-30');
  });

  it('does not mutate the date it was given', () => {
    const bought = new Date('2026-03-10T09:00:00Z');
    firstRenewalDate(bought, 'monthly');
    expect(bought.toISOString()).toBe('2026-03-10T09:00:00.000Z');
  });
});

describe('describeFirstRenewal', () => {
  it('names the date the first automatic payment lands', () => {
    expect(describeFirstRenewal(new Date('2026-03-10T09:00:00Z'), 'monthly')).toBe('10 April');
    expect(describeFirstRenewal(new Date('2026-03-10T09:00:00Z'), 'weekly')).toBe('17 March');
  });

  it('reads the date in Lagos time, not the runtime default', () => {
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
    const p = buildAutoRenewPayload({
      ...base,
      params: { ...base.params, planId: '', itemId: '   ' },
    })!;
    expect(p.billerParams).not.toHaveProperty('planId');
    expect(p.billerParams).not.toHaveProperty('itemId');
  });

  it('refuses rather than posting a request the server will reject', () => {
    expect(buildAutoRenewPayload({ ...base, amount: 0 })).toBeNull();
    expect(buildAutoRenewPayload({ ...base, amount: -5 })).toBeNull();
    expect(buildAutoRenewPayload({ ...base, amount: NaN })).toBeNull();
    expect(buildAutoRenewPayload({ ...base, name: '   ' })).toBeNull();
  });

  it('offers exactly the kinds the server will SCHEDULE', () => {
    expect([...AUTO_RENEW_SCHEDULABLE_KINDS]).toEqual(['cable', 'electricity']);
  });

  it('refuses a kind the server cannot schedule, instead of posting a doomed request', () => {
    for (const kind of ['airtime', 'data', 'betting', '']) {
      expect(
        buildAutoRenewPayload({ ...base, billerKind: kind as 'cable' }),
        kind,
      ).toBeNull();
    }
  });

  it('requires the parameters each biller genuinely needs', () => {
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
    const post = vi.fn().mockResolvedValue({});
    const mintGrant = vi.fn();

    return createAutoRenewSubscription({ payload, pin: '1234', mintGrant, post }).then((r) => {
      expect(r).toEqual({ ok: true });
      expect(post).toHaveBeenCalledTimes(1);
      const body = post.mock.calls[0][0];
      expect(body.pin, 'the create route refuses a request with no PIN').toBe('1234');
      expect(body.billerKind).toBe('electricity');
      expect(body.nextPaymentDate).toBe(payload.nextPaymentDate);
      expect(mintGrant).not.toHaveBeenCalled();
    });
  });

  it('mints a FRESH biometric grant, because the purchase burned the first one', async () => {
    const post = vi.fn().mockResolvedValue({});
    const mintGrant = vi.fn().mockResolvedValue('fresh-nonce');

    const r = await createAutoRenewSubscription({ payload, mintGrant, post });
    expect(r).toEqual({ ok: true });
    expect(post.mock.calls[0][0].biometricAuthorization).toBe('fresh-nonce');
    expect(post.mock.calls[0][0].pin).toBeUndefined();
  });

  it('uses a grant that has NOT been spent, without raising a second prompt', async () => {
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
    expect(post.mock.calls[0][0]).not.toHaveProperty('chargeNow');
    expect(post.mock.calls[0][0]).not.toHaveProperty('immediate');
  });

  it('binds the grant to the amount the request actually carries', async () => {
    const mintGrant = vi.fn().mockResolvedValue('n');
    await createAutoRenewSubscription({
      payload,
      mintGrant,
      post: vi.fn().mockResolvedValue({}),
    });
    expect(mintGrant).toHaveBeenCalledWith(5000, expect.any(String));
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
    expect(post).not.toHaveBeenCalled();
    expect((r as { reason: string }).reason).toMatch(/payment went through/i);
  });

  it('never throws, and always says why — the purchase has already succeeded', async () => {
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

describe('the intervals a bill actually falls on', () => {
  it('offers four, shortest to longest', () => {
    expect([...AUTO_RENEW_FREQUENCIES]).toEqual(['weekly', 'every_2_weeks', 'every_3_weeks', 'monthly']);
  });

  it('advances a day-based interval by whole days, with no month drift', () => {
    const from = new Date('2026-03-10T09:00:00Z');
    expect(firstRenewalDate(from, 'every_2_weeks').toISOString().slice(0, 10)).toBe('2026-03-24');
    expect(firstRenewalDate(from, 'every_3_weeks').toISOString().slice(0, 10)).toBe('2026-03-31');
  });

  it('rolls a day-based interval over a month end without clamping', () => {
    expect(firstRenewalDate(new Date('2026-01-25T09:00:00Z'), 'every_2_weeks').toISOString().slice(0, 10))
      .toBe('2026-02-08');
    expect(firstRenewalDate(new Date('2026-02-20T09:00:00Z'), 'every_3_weeks').toISOString().slice(0, 10))
      .toBe('2026-03-13');
  });

  it('describes each one in words, from one place', () => {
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
    const chosen = new Date('2026-10-09T00:00:00Z');
    const p = buildAutoRenewPayload({ ...base, firstPaymentAt: chosen })!;
    expect(p.nextPaymentDate).toBe(chosen.toISOString());
  });

  it('falls back to the computed date when none is chosen', () => {
    const p = buildAutoRenewPayload({ ...base, firstPaymentAt: null })!;
    expect(p.nextPaymentDate.slice(0, 10)).toBe('2026-04-10');
    expect(buildAutoRenewPayload(base)!.nextPaymentDate.slice(0, 10)).toBe('2026-04-10');
  });

  it('still refuses a payload that cannot describe a renewal', () => {
    expect(buildAutoRenewPayload({ ...base, amount: 0, firstPaymentAt: new Date() })).toBeNull();
  });

  it('formats a chosen date in Lagos time', () => {
    expect(describeDate(new Date('2026-10-08T23:30:00Z'))).toBe('9 October');
    expect(describeDate(new Date('2026-10-09T12:00:00Z'))).toBe('9 October');
  });
});
