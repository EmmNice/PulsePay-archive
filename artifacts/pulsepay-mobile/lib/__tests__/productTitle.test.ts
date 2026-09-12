/**
 * The mobile mirror of the api-server's `src/bills/productTitle.ts`.
 *
 * The two are duplicated rather than shared, because there is no shared runtime package between
 * the mobile app and the api-server — the same reason `lib/customerFacing.ts` mirrors
 * `transactions/customerFacing.ts`, and the same reason the brand mark is duplicated.
 *
 * Duplication without a pin is drift, and drift here is visible: a subscription row would read one
 * way from the server's `displayTarget` and another way from the local fallback, on the same
 * screen, for the same subscription. So the CASES BELOW ARE DELIBERATELY THE SAME CASES as
 * `api-server/src/bills/__tests__/productTitle.test.ts`. If you change one file, change both.
 */
import { describe, expect, it } from 'vitest';
import {
  describeSubscriptionBiller,
  formatCustomerIdentifier,
  groupIdentifierDigits,
  sanitizeProductTitle,
} from '../subscriptionsLogic';

describe('sanitizeProductTitle: a duplicated brand prefix', () => {
  it('collapses the same brand repeated adjacently', () => {
    expect(sanitizeProductTitle('DStv DStv Padi')).toBe('DStv Padi');
  });

  it("collapses it case-insensitively, keeping the label's own casing", () => {
    expect(sanitizeProductTitle('GOTV GOtv Jinja')).toBe('GOtv Jinja');
    expect(sanitizeProductTitle('dstv DStv Compact Plus')).toBe('DStv Compact Plus');
  });

  it('collapses a triple', () => {
    expect(sanitizeProductTitle('DStv DSTV dstv Padi')).toBe('dstv Padi');
  });

  it('leaves a SINGLE leading brand completely alone', () => {
    expect(sanitizeProductTitle('DStv Padi')).toBe('DStv Padi');
    expect(sanitizeProductTitle('GOtv Jinja')).toBe('GOtv Jinja');
    expect(sanitizeProductTitle('Ikeja Electric')).toBe('Ikeja Electric');
  });

  it('does not collapse two different tokens that merely look similar', () => {
    expect(sanitizeProductTitle('DStv Showmax Bundle')).toBe('DStv Showmax Bundle');
  });

  it('does not collapse a repeat that is not adjacent', () => {
    expect(sanitizeProductTitle('DStv Padi DStv')).toBe('DStv Padi DStv');
  });
});

describe('sanitizeProductTitle: a raw slug in prose', () => {
  it('turns the reported cable title into a human one', () => {
    expect(sanitizeProductTitle('DSTV (dstv-padi-n4-400) for IUC: 2488624255')).toBe('DStv Padi');
  });

  it('handles the bare `provider planName` form', () => {
    expect(sanitizeProductTitle('dstv dstv-padi-n4-400')).toBe('DStv Padi');
  });

  it('strips the price-ish tail but keeps the product name', () => {
    expect(sanitizeProductTitle('startimes-nova-900')).toBe('StarTimes Nova');
    expect(sanitizeProductTitle('gotv-jinja-n2-700')).toBe('GOtv Jinja');
  });

  it('keeps a trailing segment that is not price-ish', () => {
    expect(sanitizeProductTitle('mtn-1-5gb')).toBe('MTN 1 5GB');
  });

  it('does not treat a hyphenated human title as a slug', () => {
    expect(sanitizeProductTitle('DStv Compact-Plus')).toBe('DStv Compact-Plus');
    expect(sanitizeProductTitle('Pay-As-You-Go')).toBe('Pay-As-You-Go');
  });

  it('keeps a slug that is nothing but digits', () => {
    expect(sanitizeProductTitle('400-500')).toBe('400');
  });

  it('removes the trailing identifier clause in each form the write paths produce', () => {
    expect(sanitizeProductTitle('DStv Padi for IUC: 2488624255')).toBe('DStv Padi');
    expect(sanitizeProductTitle('Ikeja electricity for meter 0121567890')).toBe('Ikeja electricity');
    expect(sanitizeProductTitle('DStv Padi on 2488624255')).toBe('DStv Padi');
    expect(sanitizeProductTitle('DStv Padi (IUC: 2488624255)')).toBe('DStv Padi');
  });

  it('leaves a digit run that is part of the product name', () => {
    expect(sanitizeProductTitle('DStv Padi 2 Months')).toBe('DStv Padi 2 Months');
    expect(sanitizeProductTitle('Smile 15GB Bundle')).toBe('Smile 15GB Bundle');
  });

  it('unwraps a shouted internal channel name', () => {
    expect(sanitizeProductTitle('(FUNDING)')).toBe('Funding');
    expect(sanitizeProductTitle('(CARD_FUNDING)')).toBe('Card funding');
  });

  it('does not unwrap a parenthetical that is real prose', () => {
    expect(sanitizeProductTitle('(Renewal for June)')).toBe('(Renewal for June)');
  });
});

describe('sanitizeProductTitle: totality', () => {
  it('never returns undefined-ish text for absent input', () => {
    for (const empty of [null, undefined, '', '   ', '\n\t']) {
      expect(sanitizeProductTitle(empty)).toBe('');
    }
  });

  it('survives a value that is not a string at all', () => {
    expect(sanitizeProductTitle(42)).toBe('42');
    expect(sanitizeProductTitle({})).toBe('[object Object]');
    expect(sanitizeProductTitle([])).toBe('');
  });

  it('returns an unrecognised title trimmed and otherwise byte-identical', () => {
    const untouched = [
      'Rent',
      'Save for school fees',
      'Netflix Premium',
      'Ikeja Electric prepaid',
      'N4,400 monthly',
      'AEDC Postpaid Band A',
    ];
    for (const title of untouched) {
      expect(sanitizeProductTitle(title)).toBe(title);
      expect(sanitizeProductTitle(`  ${title}  `)).toBe(title);
    }
  });

  it('is idempotent', () => {
    for (const raw of [
      'DStv DStv Padi',
      'DSTV (dstv-padi-n4-400) for IUC: 2488624255',
      'GOTV GOtv Jinja',
      'Ikeja Electric',
      '(FUNDING)',
    ]) {
      const once = sanitizeProductTitle(raw);
      expect(sanitizeProductTitle(once)).toBe(once);
    }
  });
});

describe('formatCustomerIdentifier', () => {
  it('groups a smartcard and a meter', () => {
    expect(formatCustomerIdentifier('cable', '2488624255')).toBe('Smartcard 2488 6242 55');
    expect(formatCustomerIdentifier('electricity', '0121567890')).toBe('Meter 0121 5678 90');
  });

  it('does NOT mask or truncate — every digit survives', () => {
    const raw = '0121567890';
    const shown = formatCustomerIdentifier('electricity', raw);
    expect(shown.replace(/\D/g, '')).toBe(raw);
    expect(shown).not.toContain('*');
    expect(shown).not.toContain('•');
    expect(shown).not.toContain('…');
  });

  it('labels a phone line for the airtime and data kinds', () => {
    expect(formatCustomerIdentifier('airtime', '08031234567')).toBe('Phone 0803 1234 567');
    expect(formatCustomerIdentifier('data', '08031234567')).toBe('Phone 0803 1234 567');
  });

  it('regroups a value that already had separators in it', () => {
    expect(formatCustomerIdentifier('cable', '2488-6242-55')).toBe('Smartcard 2488 6242 55');
  });

  it('omits the label rather than guessing one for an unknown kind', () => {
    expect(formatCustomerIdentifier('carrier-pigeon', '2488624255')).toBe('2488 6242 55');
    expect(formatCustomerIdentifier(null, '2488624255')).toBe('2488 6242 55');
  });

  it('passes an alphanumeric reference through unchanged rather than dropping its letters', () => {
    expect(formatCustomerIdentifier('cable', 'ABC-123-XY')).toBe('Smartcard ABC-123-XY');
  });

  it("returns '' for absent input, never 'undefined'", () => {
    for (const empty of [null, undefined, '', '   ']) {
      expect(formatCustomerIdentifier('cable', empty)).toBe('');
    }
    expect(formatCustomerIdentifier(undefined, undefined)).not.toContain('undefined');
  });
});

describe('groupIdentifierDigits', () => {
  it('groups in fours with the remainder trailing', () => {
    expect(groupIdentifierDigits('2488624255')).toBe('2488 6242 55');
    expect(groupIdentifierDigits('12345678')).toBe('1234 5678');
    expect(groupIdentifierDigits('123')).toBe('123');
  });

  it("returns '' when there are no digits", () => {
    expect(groupIdentifierDigits('ABC')).toBe('');
    expect(groupIdentifierDigits(null)).toBe('');
  });
});

describe('describeSubscriptionBiller no longer shows a customer machine text', () => {
  it('describes a cable renewal without the slug or a bare smartcard', () => {
    const line = describeSubscriptionBiller('cable', {
      provider: 'dstv',
      planName: 'dstv-padi-n4-400',
      smartcardNumber: '2488624255',
    });
    // Was: "DSTV dstv-padi-n4-400 on 2488624255".
    expect(line).toBe('DStv Padi · Smartcard 2488 6242 55');
    expect(line).not.toContain('dstv-padi-n4-400');
  });

  it('describes an electricity renewal with a readable meter', () => {
    // Was: "Ikeja (prepaid) · meter 0121567890".
    expect(
      describeSubscriptionBiller('electricity', {
        provider: 'Ikeja',
        meterNumber: '0121567890',
        meterType: 'prepaid',
      }),
    ).toBe('Ikeja electricity (prepaid) · Meter 0121 5678 90');
  });

  it('matches the api-server serialiser for the same row', () => {
    /*
     * The drift pin. `subscriptions/displaySerialiser.ts::subscriptionDisplayTarget` builds this
     * same line server-side, and the screens prefer the server's value with this as the fallback.
     * If the two disagree, a subscription changes its description depending on which one answered.
     */
    expect(
      describeSubscriptionBiller('cable', {
        provider: 'dstv',
        planName: 'dstv-padi-n4-400',
        smartcardNumber: '2488624255',
      }),
    ).toBe('DStv Padi · Smartcard 2488 6242 55');
  });

  it('leaves the airtime and data wording alone', () => {
    /*
     * Unchanged deliberately: neither carries a slug, and `formatNgPhone` already groups the
     * number. Only the two kinds that were reported were touched.
     */
    expect(describeSubscriptionBiller('airtime', { network: 'MTN', phoneNumber: '08031234567' })).toBe(
      'MTN airtime to 0803 123 4567',
    );
    expect(describeSubscriptionBiller('data', { network: 'GLO', phoneNumber: '08051234567' })).toBe(
      'GLO data to 0805 123 4567',
    );
  });

  it('still returns null when there is no biller or no identifier', () => {
    expect(describeSubscriptionBiller(null, {})).toBeNull();
    expect(describeSubscriptionBiller('cable', {})).toBeNull();
    expect(describeSubscriptionBiller('electricity', { provider: 'Ikeja' })).toBeNull();
    expect(describeSubscriptionBiller('cable', 'nonsense')).toBeNull();
  });

  it('never renders the word undefined', () => {
    for (const params of [null, undefined, {}, [], 'x', 7]) {
      for (const kind of ['cable', 'electricity', 'airtime', 'data', null]) {
        expect(describeSubscriptionBiller(kind, params) ?? '').not.toContain('undefined');
      }
    }
  });
});
