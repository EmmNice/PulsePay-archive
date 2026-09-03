import { describe, expect, it } from 'vitest';
import { buildAutoRenewPayload, firstRenewalDate } from '../autoRenew';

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

describe('buildAutoRenewPayload', () => {
  const base = {
    billerKind: 'airtime' as const,
    name: 'MTN airtime',
    amount: 1000,
    frequency: 'monthly' as const,
    params: { network: 'MTN', phoneNumber: '08031234567' },
    purchasedAt: new Date('2026-03-10T09:00:00Z'),
  };

  it('produces exactly what the create route accepts', () => {
    const p = buildAutoRenewPayload(base)!;
    expect(p).toBeTruthy();
    // The route's regex is ^\d+(\.\d{1,2})?$ — a bare number would be rejected.
    expect(p.amount).toBe('1000.00');
    expect(p.amount).toMatch(/^\d+(\.\d{1,2})?$/);
    expect(p.frequency).toBe('monthly');
    expect(p.billerKind).toBe('airtime');
    expect(p.billerParams).toEqual({ network: 'MTN', phoneNumber: '08031234567' });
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
      params: { network: 'MTN', phoneNumber: '08031234567', planId: '', itemId: '   ' },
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

  it('requires the parameters each biller genuinely needs', () => {
    /*
     * A subscription accepted with a missing parameter would be created, then suspend itself
     * on its first automated cycle with an error the customer never asked for. Cheaper to
     * refuse here.
     */
    expect(buildAutoRenewPayload({ ...base, params: { phoneNumber: '08031234567' } })).toBeNull();
    expect(buildAutoRenewPayload({ ...base, params: { network: 'MTN' } })).toBeNull();

    // Data needs a plan on top of the airtime fields.
    expect(
      buildAutoRenewPayload({
        ...base,
        billerKind: 'data',
        params: { network: 'MTN', phoneNumber: '08031234567' },
      }),
    ).toBeNull();
    expect(
      buildAutoRenewPayload({
        ...base,
        billerKind: 'data',
        params: { network: 'MTN', phoneNumber: '08031234567', planId: 'mtn-1gb' },
      }),
    ).toBeTruthy();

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
