import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
  { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Wallet', recipientBankCode: 'pulsepay', recipientBankName: 'PulsePay', transferType: 'internal', useCount: 20 },
  { recipientAccountNumber: '0127777777', recipientAccountName: 'Ngozi Default', recipientBankCode: 'internal', recipientBankName: 'PulsePay', useCount: 3 },
];

describe('matchBeneficiaries', () => {
  it('suggests beneficiaries whose account starts with the typed digits', () => {
    const m = matchBeneficiaries(BENES, '012');
    expect(m.map((b) => b.recipientAccountNumber)).toEqual(['0123456789', '0129999999']);
  });

  it('excludes PulsePay wallets — unreachable via bank transfer', () => {
    const m = matchBeneficiaries(BENES, '012');
    expect(m.length).toBeGreaterThan(0);
    expect(m.some(isInternalBeneficiary)).toBe(false);
    expect(m.map((b) => b.recipientAccountName)).not.toContain('Ada Wallet');
    expect(m.map((b) => b.recipientAccountName)).not.toContain('Ngozi Default');
  });

  it('does nothing before a digit is typed or beyond ten', () => {
    expect(matchBeneficiaries(BENES, '')).toEqual([]);
    expect(matchBeneficiaries(BENES, '01234567890')).toEqual([]);
  });

  it('still matches a fully-typed saved account, so its bank can be one-tap filled', () => {
    const m = matchBeneficiaries(BENES, '0123456789');
    expect(m.map((b) => b.recipientAccountNumber)).toContain('0123456789');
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
  const MIN = 100;
  const FEE = 50;

  it('accepts a valid amount within balance', () => {
    expect(validateTransferAmount('5000', 20000, MIN)).toEqual({ ok: true });
  });
  it('rejects empty, zero and non-numbers', () => {
    expect(validateTransferAmount('', 100, MIN).ok).toBe(false);
    expect(validateTransferAmount('0', 100, MIN)).toMatchObject({ ok: false, code: 'not_a_number' });
    expect(validateTransferAmount('abc', 100, MIN)).toMatchObject({ ok: false, code: 'not_a_number' });
  });
  it('enforces the minimum, matching the server', () => {
    expect(validateTransferAmount('5', 100, MIN)).toMatchObject({ ok: false, code: 'too_small' });
  });
  it('refuses the ₦50 that reached the PIN pad in production', () => {
    const v = validateTransferAmount('50', 7085, MIN);
    expect(v).toMatchObject({ ok: false, code: 'too_small' });
    if (!v.ok) expect(v.message).toContain('₦100');
  });
  it('rejects more than two decimal places, matching the server', () => {
    expect(validateTransferAmount('100.999', 5000, MIN)).toMatchObject({ ok: false, code: 'too_precise' });
    expect(validateTransferAmount('100.99', 5000, MIN)).toEqual({ ok: true });
  });
  it('rejects more than the available balance', () => {
    expect(validateTransferAmount('25000', 20000, MIN)).toMatchObject({ ok: false, code: 'insufficient' });
  });
  it('skips the balance check when balance is unknown', () => {
    expect(validateTransferAmount('25000', null, MIN)).toEqual({ ok: true });
  });

  describe('the balance check covers the fee, not just the amount', () => {
    it('refuses when amount fits but amount + fee does not', () => {
      const v = validateTransferAmount('100', 120, MIN, FEE);
      expect(v).toMatchObject({ ok: false, code: 'insufficient' });
      if (!v.ok) {
        expect(v.message).toContain('150.00');
        expect(v.message).toContain('50');
      }
    });

    it('accepts when the balance covers amount + fee exactly', () => {
      expect(validateTransferAmount('100', 150, MIN, FEE)).toEqual({ ok: true });
    });

    it('compares in kobo, so a customer is not refused their own balance', () => {
      expect(validateTransferAmount('100.10', 150.1, MIN, FEE)).toEqual({ ok: true });
    });

    it('keeps the simpler message when there is genuinely no fee', () => {
      const v = validateTransferAmount('25000', 20000, MIN, 0);
      expect(v).toMatchObject({ ok: false, code: 'insufficient' });
      if (!v.ok) expect(v.message).not.toContain('fee');
    });
  });
});

describe('bankShortCode', () => {
  it('uses the initialism people actually say, not the first word', () => {
    expect(bankShortCode('Guaranty Trust Bank')).toBe('GTB');
    expect(bankShortCode('United Bank for Africa')).toBe('UBA');
    expect(bankShortCode('First City Monument Bank')).toBe('FCMB');
  });

  it('matches regardless of punctuation, case or a Plc suffix', () => {
    expect(bankShortCode('GTBank Plc')).toBe('GTB');
    expect(bankShortCode('gtbank')).toBe('GTB');
    expect(bankShortCode('Access Bank Plc')).toBe('ACCESS');
    expect(bankShortCode('ZENITH BANK PLC')).toBe('ZENITH');
  });

  it('derives a tag for banks that are not in the map', () => {
    expect(bankShortCode('Sparkle Microfinance Bank')).toBe('SPARKLE');
    expect(bankShortCode('Rubies Bank')).toBe('RUBIES');
  });

  it('strips the words every bank shares', () => {
    expect(bankShortCode('Citibank Nigeria Limited')).toBe('CITIBANK');
  });

  it('never returns a blank tag for a non-blank name', () => {
    expect(bankShortCode('Commercial Bank')).toBe('COMMERCIA');
  });

  it('returns an empty string for no name, so the caller can omit the badge', () => {
    expect(bankShortCode('')).toBe('');
    expect(bankShortCode(null)).toBe('');
    expect(bankShortCode(undefined)).toBe('');
  });

  it('respects the length cap on BOTH paths', () => {
    expect(bankShortCode('Moniepoint Microfinance Bank', 4)).toBe('MONI');
    expect(bankShortCode('Sparkle Microfinance Bank', 4)).toBe('SPAR');
  });
});

describe('recipientInitials', () => {
  it('takes the first letter of the first two words', () => {
    expect(recipientInitials('GODSON CHUKWUEMEKA')).toBe('GC');
  });

  it('handles a single-word name without reading past the end', () => {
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
    expect(recipientShortName('GODSON CHUKWUEMEKA')).toBe('Godson');
    expect(recipientShortName('tola adeyemi')).toBe('Tola');
  });

  it('names something rather than nothing when there is no name', () => {
    expect(recipientShortName('')).toBe('Recipient');
    expect(recipientShortName(null)).toBe('Recipient');
  });
});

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

describe('send-external states the fee, the total and the floor before the PIN', () => {
  const read = () =>
    readFileSync(join(__dirname, '..', '..', 'app', 'send-external.tsx'), 'utf8');
  const codeOnly = (s: string) =>
    s
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('no longer hardcodes a "Free" fee row', () => {
    expect(codeOnly(read())).not.toMatch(/label:\s*'Fee',\s*value:\s*'Free'/);
  });

  it('asks the server what the transfer costs', () => {
    const code = codeOnly(read());
    expect(code).toContain('/api/pricing/fee-preview');
    expect(code).toMatch(/staleTime:\s*0/);
  });

  it('shows the fee and the total from the quote, not from a literal', () => {
    const code = codeOnly(read());
    expect(code).toMatch(/feeQuote\?\.fee|feeQuote\.fee/);
    expect(code).toMatch(/Total to be debited/);
  });

  describe('and the HEADLINE is the total, not the amount', () => {
    it('hands the server fee to the sheet instead of building its own rows', () => {
      const code = codeOnly(read());
      expect(code).toMatch(/utilityFee=\{feeQuote\?\.fee\}/);
      expect(code, 'the fee row must come from the sheet, not from this screen').not.toMatch(
        /label:\s*'Fee',\s*value:\s*feeQuote/,
      );
      expect(code).not.toMatch(/label:\s*'Total to be debited',\s*value:\s*formatNaira/);
    });

    it('labels the rows for a transfer rather than a utility package', () => {
      const code = codeOnly(read());
      expect(code).toMatch(/feeLabels=\{\{[^}]*base: 'Transfer amount'/);
      expect(code).toMatch(/total: 'Total to be debited'/);
      expect(code).toMatch(/fee: 'PulsePay fee'/);
    });

    it('blocks confirm when the fee could not be read', () => {
      const code = codeOnly(read());
      expect(code).toMatch(/utilityFeeUnavailable=\{!feeQuote && !feeQuoteQ\.isLoading\}/);
      expect(code).toMatch(/onRetryUtilityFee=/);
    });

    it('the sheet derives every figure from one payable, including the spinner', () => {
      const sheet = codeOnly(
        readFileSync(
          join(__dirname, '..', '..', 'components', 'CheckoutSheet.tsx'),
          'utf8',
        ),
      );
      // Airtime/data pay the full price, less any cashback the customer chose to spend.
      expect(sheet).toContain('const payable = charge ? charge.total : Math.round((amount - paidWithCashback) * 100) / 100;');
      expect(sheet).toMatch(/\{formatNaira\(payable\)\}/);
      expect(sheet).toContain('checkAffordability(payable, sourceBalance)');
      expect(sheet, 'the spinner must not quote the pre-fee amount').toMatch(
        /Paying \{formatNaira\(payable\)\}/,
      );
      expect(sheet, 'nor may the biometric prompt').toMatch(
        /biometricPrompt=\{confirmLabel \?\? `Pay \$\{formatNaira\(payable\)\}`\}/,
      );
    });
  });

  it('passes the SERVER floor and the SERVER fee into validation', () => {
    const code = codeOnly(read());
    expect(code).toMatch(
      /validateTransferAmount\(\s*amount,\s*availableBalance,\s*feeQuote\.minimumTransferNgn,\s*feeQuote\.fee,?\s*\)/,
    );
    expect(code, 'a two-argument call would silently take the old default').not.toMatch(
      /validateTransferAmount\(amount,\s*availableBalance\)/,
    );
  });

  it('refuses to open the PIN sheet before the fee is known', () => {
    const code = codeOnly(read());
    const errAt = code.indexOf('feeQuoteQ.isError');
    const missingAt = code.indexOf('if (!feeQuote)');
    const openAt = code.indexOf('setReviewOpen(true)');
    expect(errAt, 'no guard for a failed fee lookup').toBeGreaterThan(-1);
    expect(missingAt, 'no guard for an unloaded fee').toBeGreaterThan(-1);
    expect(openAt).toBeGreaterThan(-1);
    expect(errAt).toBeLessThan(openAt);
    expect(missingAt).toBeLessThan(openAt);
  });

  it('does not hardcode the minimum in the bundle', () => {
    const code = codeOnly(read());
    expect(code).not.toMatch(/minimumTransferNgn\s*[:=]\s*\d+/);
  });
});
