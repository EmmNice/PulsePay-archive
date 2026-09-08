import { describe, it, expect } from 'vitest';
import {
  bankShortCode,
  beneficiaryDestination,
  filterBanks,
  isInternalBeneficiary,
  matchBeneficiaries,
  maskAccountForDisplay,
  recentBeneficiaries,
  recipientInitials,
  recipientShortName,
  validateTransferAmount,
  type Beneficiary,
} from '../transferLogic';

const BANKS = [
  { code: '000013', name: 'Guaranty Trust Bank' },
  { code: '000015', name: 'Zenith Bank' },
  { code: '000014', name: 'Access Bank' },
  { code: '090267', name: 'Kuda Microfinance Bank' },
];

describe('filterBanks', () => {
  it('returns the whole list for an empty query', () => {
    expect(filterBanks(BANKS, '')).toHaveLength(4);
    expect(filterBanks(BANKS, '   ')).toHaveLength(4);
  });

  it('matches anywhere in the name, case-insensitively', () => {
    // "trust" must find "Guaranty Trust", which a start-only match would miss.
    expect(filterBanks(BANKS, 'trust').map((b) => b.code)).toEqual(['000013']);
    expect(filterBanks(BANKS, 'ZENITH').map((b) => b.code)).toEqual(['000015']);
    expect(filterBanks(BANKS, 'bank')).toHaveLength(4);
  });

  it('returns nothing when there is no match, so the screen can say so', () => {
    expect(filterBanks(BANKS, 'monzo')).toEqual([]);
  });
});

const BENES: Beneficiary[] = [
  { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Obi', recipientBankCode: '000013', recipientBankName: 'GTB', useCount: 5 },
  { recipientAccountNumber: '0129999999', recipientAccountName: 'Bola Ade', recipientBankCode: '000015', recipientBankName: 'Zenith', useCount: 2 },
  { recipientAccountNumber: '5551112222', recipientAccountName: 'Chidi Eze', recipientBankCode: '000014', recipientBankName: 'Access', useCount: 9 },
  /*
   * ── THIS FIXTURE WAS WRONG, AND IT HID A LIVE BUG ────────────────────────────────
   *
   * It used `recipientBankCode: ''`. The server has never written that. The internal
   * transfer route writes `bankCode: "pulsepay"` and the column's schema default is
   * `"internal"` — both truthy — while `matchBeneficiaries` filtered internal rows out
   * with `if (!b.recipientBankCode) continue`.
   *
   * So the test passed on a shape production does not produce, and the filter it was
   * guarding did nothing against the shape production does. The owner found it on a
   * screenshot: two PulsePay wallets offered on the Bank Transfer form, badged "PULS".
   *
   * The fixture now carries what the server actually writes, and a second row covers the
   * schema default so both spellings are exercised.
   */
  { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Wallet', recipientBankCode: 'pulsepay', recipientBankName: 'PulsePay', transferType: 'internal', useCount: 20 },
  { recipientAccountNumber: '0127777777', recipientAccountName: 'Ngozi Default', recipientBankCode: 'internal', recipientBankName: 'PulsePay', useCount: 3 },
];

describe('matchBeneficiaries', () => {
  it('suggests beneficiaries whose account starts with the typed digits', () => {
    const m = matchBeneficiaries(BENES, '012');
    expect(m.map((b) => b.recipientAccountNumber)).toEqual(['0123456789', '0129999999']);
  });

  it('excludes PulsePay wallets — unreachable via bank transfer', () => {
    /*
     * Asserted on the CLASSIFIER, not on `recipientBankCode !== ''`. The old assertion
     * was the same mistake as the code it was testing: it described the absence of a bank
     * code, which is not what an internal row looks like.
     */
    const m = matchBeneficiaries(BENES, '012');
    expect(m.length).toBeGreaterThan(0);
    expect(m.some(isInternalBeneficiary)).toBe(false);
    // Specifically: the two internal rows sharing the '012' prefix are both absent.
    expect(m.map((b) => b.recipientAccountName)).not.toContain('Ada Wallet');
    expect(m.map((b) => b.recipientAccountName)).not.toContain('Ngozi Default');
  });

  it('does nothing before a digit is typed or beyond ten', () => {
    expect(matchBeneficiaries(BENES, '')).toEqual([]);
    expect(matchBeneficiaries(BENES, '01234567890')).toEqual([]);
  });

  it('still matches a fully-typed saved account, so its bank can be one-tap filled', () => {
    // At 10 digits the live lookup needs a bank; a saved beneficiary provides it.
    const m = matchBeneficiaries(BENES, '0123456789');
    expect(m.map((b) => b.recipientAccountNumber)).toContain('0123456789');
    // Still external-only.
    expect(m.every((b) => b.recipientBankCode !== '')).toBe(true);
  });

  it('ranks by how often the beneficiary has been used', () => {
    const m = matchBeneficiaries(BENES, '5');
    expect(m[0].recipientAccountName).toBe('Chidi Eze');
  });

  it('de-duplicates the same account+bank', () => {
    const dupes = [...BENES, { ...BENES[0], recipientAccountName: 'Ada Obi (again)' }];
    const m = matchBeneficiaries(dupes, '0123');
    expect(m.filter((b) => b.recipientAccountNumber === '0123456789')).toHaveLength(1);
  });

  it('respects the limit', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      recipientAccountNumber: `01${String(i).padStart(8, '0')}`,
      recipientAccountName: `User ${i}`,
      recipientBankCode: '000013',
      recipientBankName: 'GTB',
      useCount: i,
    }));
    expect(matchBeneficiaries(many, '01', 4)).toHaveLength(4);
  });
});

describe('maskAccountForDisplay', () => {
  it('keeps the first four and last three digits', () => {
    expect(maskAccountForDisplay('0123456789')).toBe('0123•••789');
  });
  it('leaves short strings alone', () => {
    expect(maskAccountForDisplay('12345')).toBe('12345');
  });
});

describe('validateTransferAmount', () => {
  it('accepts a valid amount within balance', () => {
    expect(validateTransferAmount('5000', 20000)).toEqual({ ok: true });
  });
  it('rejects empty, zero and non-numbers', () => {
    expect(validateTransferAmount('', 100).ok).toBe(false);
    expect(validateTransferAmount('0', 100)).toMatchObject({ ok: false, code: 'not_a_number' });
    expect(validateTransferAmount('abc', 100)).toMatchObject({ ok: false, code: 'not_a_number' });
  });
  it('enforces the minimum, matching the server', () => {
    expect(validateTransferAmount('5', 100)).toMatchObject({ ok: false, code: 'too_small' });
  });
  it('rejects more than two decimal places, matching the server', () => {
    expect(validateTransferAmount('10.999', 100)).toMatchObject({ ok: false, code: 'too_precise' });
    expect(validateTransferAmount('10.99', 100)).toEqual({ ok: true });
  });
  it('rejects more than the available balance', () => {
    expect(validateTransferAmount('25000', 20000)).toMatchObject({ ok: false, code: 'insufficient' });
  });
  it('skips the balance check when balance is unknown', () => {
    // Balance not loaded yet must not block a legitimate amount — the server is the
    // real gate.
    expect(validateTransferAmount('25000', null)).toEqual({ ok: true });
  });
});


/*
 * ─── The recents strip display helpers ──────────────────────────────────────
 *
 * These three turn provider strings into something that fits under a 52px avatar.
 * They are tested because the alternative — a `.split(' ')[0]` inline in the JSX —
 * is exactly the kind of thing that works on "GODSON CHUKWUEMEKA" and throws on a
 * one-word account name, and the strip is the first thing on the transfer screen.
 */
describe('bankShortCode', () => {
  it('uses the initialism people actually say, not the first word', () => {
    /*
     * The whole reason this is not `name.split(' ')[0]`: nobody calls GTB "Guaranty",
     * and a tag reading GUARANTY under an avatar is not the bank the customer knows.
     */
    expect(bankShortCode('Guaranty Trust Bank')).toBe('GTB');
    expect(bankShortCode('United Bank for Africa')).toBe('UBA');
    expect(bankShortCode('First City Monument Bank')).toBe('FCMB');
  });

  it('matches regardless of punctuation, case or a Plc suffix', () => {
    // Same institution, four ways the provider list writes it.
    expect(bankShortCode('GTBank Plc')).toBe('GTB');
    expect(bankShortCode('gtbank')).toBe('GTB');
    expect(bankShortCode('Access Bank Plc')).toBe('ACCESS');
    expect(bankShortCode('ZENITH BANK PLC')).toBe('ZENITH');
  });

  it('derives a tag for banks that are not in the map', () => {
    // The map cannot list every microfinance bank in Nigeria, and should not try.
    expect(bankShortCode('Sparkle Microfinance Bank')).toBe('SPARKLE');
    expect(bankShortCode('Rubies Bank')).toBe('RUBIES');
  });

  it('strips the words every bank shares', () => {
    // "Bank", "Nigeria", "Limited" and friends carry no identity.
    expect(bankShortCode('Citibank Nigeria Limited')).toBe('CITIBANK');
  });

  it('never returns a blank tag for a non-blank name', () => {
    /*
     * The pathological case for the strip-then-take-first-word rule: a name made
     * ENTIRELY of noise words. Falls back to the original first word rather than
     * rendering an empty badge, which would read as a rendering bug.
     */
    expect(bankShortCode('Commercial Bank')).toBe('COMMERCIA');
  });

  it('returns an empty string for no name, so the caller can omit the badge', () => {
    // Not a placeholder: "—" under an avatar is worse than nothing there.
    expect(bankShortCode('')).toBe('');
    expect(bankShortCode(null)).toBe('');
    expect(bankShortCode(undefined)).toBe('');
  });

  it('respects the length cap on BOTH paths', () => {
    /*
     * Regression: the cap was applied only when the tag was derived, so it was silently
     * conditional on whether a bank happened to be in the explicit map — the same call
     * truncated "Sparkle" but not "Moniepoint".
     */
    expect(bankShortCode('Moniepoint Microfinance Bank', 4)).toBe('MONI'); // mapped
    expect(bankShortCode('Sparkle Microfinance Bank', 4)).toBe('SPAR'); // derived
  });
});

describe('recipientInitials', () => {
  it('takes the first letter of the first two words', () => {
    expect(recipientInitials('GODSON CHUKWUEMEKA')).toBe('GC');
  });

  it('handles a single-word name without reading past the end', () => {
    // The crash case for `words[1][0]`.
    expect(recipientInitials('GODSON')).toBe('G');
  });

  it('ignores punctuation the provider includes', () => {
    expect(recipientInitials('ADEYEMI, TOLA B.')).toBe('AT');
  });

  it('falls back to a question mark rather than an empty circle', () => {
    expect(recipientInitials('')).toBe('?');
    expect(recipientInitials('12345')).toBe('?');
    expect(recipientInitials(null)).toBe('?');
  });
});

describe('recipientShortName', () => {
  it('gives the first name, title-cased', () => {
    /*
     * Providers return names in full caps. A row of shouted names is what made the
     * old suggestion list hard to scan, and a 62px tile cannot hold a surname anyway.
     */
    expect(recipientShortName('GODSON CHUKWUEMEKA')).toBe('Godson');
    expect(recipientShortName('tola adeyemi')).toBe('Tola');
  });

  it('names something rather than nothing when there is no name', () => {
    expect(recipientShortName('')).toBe('Recipient');
    expect(recipientShortName(null)).toBe('Recipient');
  });
});


/**
 * Recent recipients.
 * ─────────────────────────────────────────────────────────────────────────────
 * `saved_beneficiaries` has been written on every successful transfer since the table was created,
 * and read by two things: a typeahead that only appears once the customer has started typing an
 * account number, and the fraud engine. So somebody paying the same landlord every month chose a
 * bank, typed ten digits and waited for a name lookup — every month — while PulsePay held that
 * person's details the whole time.
 *
 * Internal recipients were the worst of it: the internal transfer route writes them with
 * `transferType: "internal"`, and nothing in the app had ever displayed one.
 */
describe('recent recipients', () => {
  const external = (over: Partial<Beneficiary> = {}): Beneficiary => ({
    recipientAccountNumber: '0123456789',
    recipientAccountName: 'ADAEZE OKONKWO',
    recipientBankCode: '999992',
    recipientBankName: 'OPay',
    transferType: 'external',
    useCount: 1,
    ...over,
  });

  it('keeps the order the server gave — most recently paid first', () => {
    /*
     * `ORDER BY last_used_at DESC`, and deliberately NOT re-sorted by `useCount`. "Who did I pay
     * last" predicts the next transfer better than "who have I paid most", and a landlord paid
     * monthly must not sit permanently below a friend paid twice in one week two years ago.
     */
    const list = [
      external({ recipientAccountNumber: '1111111111', recipientAccountName: 'Recent Person', useCount: 1 }),
      external({ recipientAccountNumber: '2222222222', recipientAccountName: 'Frequent Person', useCount: 40 }),
    ];
    expect(recentBeneficiaries(list).map((b) => b.recipientAccountNumber)).toEqual([
      '1111111111',
      '2222222222',
    ]);
  });

  it('INCLUDES internal recipients, unlike the typeahead', () => {
    /*
     * `matchBeneficiaries` excludes them because a PulsePay wallet is not reachable through the
     * bank-transfer form. Here they are the best entries in the list: sending to them is instant
     * and free.
     */
    const internal = external({
      recipientAccountNumber: '1100090640',
      recipientAccountName: 'Ada Obi',
      recipientBankCode: 'pulsepay',
      recipientBankName: 'PulsePay',
      transferType: 'internal',
    });
    expect(recentBeneficiaries([internal])).toHaveLength(1);
  });

  it('de-duplicates by account number, keeping the most recent', () => {
    const list = [
      external({ recipientAccountName: 'NEW NAME' }),
      external({ recipientAccountName: 'OLD NAME' }),
    ];
    const result = recentBeneficiaries(list);
    expect(result).toHaveLength(1);
    expect(result[0]!.recipientAccountName).toBe('NEW NAME');
  });

  it('drops a row with no name, because digits are not recognisable', () => {
    expect(recentBeneficiaries([external({ recipientAccountName: '   ' })])).toEqual([]);
  });

  it('drops a row with no account number, which cannot be sent to', () => {
    expect(recentBeneficiaries([external({ recipientAccountNumber: '' })])).toEqual([]);
  });

  it('caps the list', () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      external({ recipientAccountNumber: `01234567${String(i).padStart(2, '0')}` }),
    );
    expect(recentBeneficiaries(many)).toHaveLength(6);
    expect(recentBeneficiaries(many, 3)).toHaveLength(3);
  });

  it('returns nothing for an account that has never sent money', () => {
    // The screen renders no heading at all in this case: an empty "Recent recipients" is a promise
    // about a feature the customer cannot use yet.
    expect(recentBeneficiaries([])).toEqual([]);
  });
});

describe('where tapping a recipient goes', () => {
  it('sends an external recipient to the bank form, prefilled', () => {
    const destination = beneficiaryDestination({
      recipientAccountNumber: '0123456789',
      recipientAccountName: 'ADAEZE OKONKWO',
      recipientBankCode: '999992',
      recipientBankName: 'OPay',
      transferType: 'external',
    });

    expect(destination.pathname).toBe('/send-external');
    expect(destination.params).toEqual({
      account: '0123456789',
      bank: '999992',
      bankName: 'OPay',
      name: 'ADAEZE OKONKWO',
    });
  });

  it('carries the bank NAME as well as the code', () => {
    /*
     * The code is what the transfer is sent with; the name is what the field displays. The screen
     * cannot derive one from the other until the bank list has loaded, so sending only the code
     * would leave the field reading as empty on exactly the path that exists to avoid filling
     * fields in.
     */
    const { params } = beneficiaryDestination({
      recipientAccountNumber: '0123456789',
      recipientAccountName: 'A B',
      recipientBankCode: '058',
      recipientBankName: 'GTBank',
    });
    expect(params.bank).toBe('058');
    expect(params.bankName).toBe('GTBank');
  });

  it.each([
    ['transferType', { transferType: 'internal', recipientBankCode: '' }],
    ['the route-written bank code', { recipientBankCode: 'pulsepay' }],
    ['the schema default', { recipientBankCode: 'internal' }],
  ])('recognises a PulsePay recipient from %s', (_label, over) => {
    /*
     * Checked three ways because three writers fill this column, and getting it wrong sends somebody
     * to the bank-transfer form for a PulsePay wallet — where the account lookup would offer to
     * redirect them back, a loop with a name resolution in the middle of it.
     */
    const base: Beneficiary = {
      recipientAccountNumber: '1100090640',
      recipientAccountName: 'Ada Obi',
      recipientBankName: 'PulsePay',
      recipientBankCode: '',
    };
    const destination = beneficiaryDestination({ ...base, ...over });

    expect(destination.pathname).toBe('/send-internal');
    expect(destination.params).toEqual({ account: '1100090640' });
  });
});
