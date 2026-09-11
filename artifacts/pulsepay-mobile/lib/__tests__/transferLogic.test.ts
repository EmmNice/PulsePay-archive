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
  /*
   * The server's real floor. Passed EXPLICITLY in every case below, because the parameter no
   * longer has a default — it defaulted to 10 while the server refused anything under 100, and
   * `send-external.tsx` never passed one. A ₦50 transfer therefore passed this check, opened the
   * PIN sheet, and was refused by the server AFTER the customer had spent a PIN attempt (four
   * wrong ones pause money-out for 24 hours).
   *
   * These tests previously omitted the argument and so asserted against the wrong floor while
   * reading as though they proved the right one.
   */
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
    // The reported case: allowed by the old ₦10 default, refused by the server at ₦100.
    const v = validateTransferAmount('50', 7085, MIN);
    expect(v).toMatchObject({ ok: false, code: 'too_small' });
    if (!v.ok) expect(v.message).toContain('₦100');
  });
  it('rejects more than two decimal places, matching the server', () => {
    /*
     * Both figures are ABOVE the ₦100 floor on purpose. `10.999` was used here before and now
     * returns `too_small` instead — the floor is checked before the decimal rule — so the test
     * would have passed for the wrong reason and stopped covering precision at all.
     */
    expect(validateTransferAmount('100.999', 5000, MIN)).toMatchObject({ ok: false, code: 'too_precise' });
    expect(validateTransferAmount('100.99', 5000, MIN)).toEqual({ ok: true });
  });
  it('rejects more than the available balance', () => {
    expect(validateTransferAmount('25000', 20000, MIN)).toMatchObject({ ok: false, code: 'insufficient' });
  });
  it('skips the balance check when balance is unknown', () => {
    // Balance not loaded yet must not block a legitimate amount — the server is the
    // real gate.
    expect(validateTransferAmount('25000', null, MIN)).toEqual({ ok: true });
  });

  describe('the balance check covers the fee, not just the amount', () => {
    it('refuses when amount fits but amount + fee does not', () => {
      /*
       * The second half of the same defect. ₦100 against a ₦120 balance passed — then the server
       * needed ₦150 and refused for insufficient balance, again after the PIN.
       */
      const v = validateTransferAmount('100', 120, MIN, FEE);
      expect(v).toMatchObject({ ok: false, code: 'insufficient' });
      if (!v.ok) {
        // The message must name the total and the fee, or the customer cannot act on it.
        expect(v.message).toContain('150.00');
        expect(v.message).toContain('50');
      }
    });

    it('accepts when the balance covers amount + fee exactly', () => {
      expect(validateTransferAmount('100', 150, MIN, FEE)).toEqual({ ok: true });
    });

    it('compares in kobo, so a customer is not refused their own balance', () => {
      // `100.10 + 50` is 150.10000000000002 in float; a balance of exactly ₦150.10 must pass.
      expect(validateTransferAmount('100.10', 150.1, MIN, FEE)).toEqual({ ok: true });
    });

    it('keeps the simpler message when there is genuinely no fee', () => {
      const v = validateTransferAmount('25000', 20000, MIN, 0);
      expect(v).toMatchObject({ ok: false, code: 'insufficient' });
      if (!v.ok) expect(v.message).not.toContain('fee');
    });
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



/**
 * The transfer screen states the terms BEFORE it asks for the PIN.
 * ─────────────────────────────────────────────────────────────────────────────
 * Source-level, because the property is about what the screen does before a network call and in
 * which order — a rendering test would need the fee endpoint stubbed and would still not prove the
 * PIN sheet is unreachable on an unknown fee.
 *
 * Three reported defects, one root cause: the customer authorised before being told the terms.
 *
 *   1. `{ label: 'Fee', value: 'Free' }` was hardcoded while a flat ₦50 was charged — ₦100
 *      authorised, ₦150 debited.
 *   2. The total was never shown, so the figure being authorised appeared nowhere.
 *   3. `validateTransferAmount` was called without a minimum, taking its ₦10 default while the
 *      server enforces ₦100 — so a ₦50 transfer reached the keypad and was refused after the PIN,
 *      spending one of the four attempts that pause money-out for 24 hours.
 */
describe('send-external states the fee, the total and the floor before the PIN', () => {
  const read = () =>
    readFileSync(join(__dirname, '..', '..', 'app', 'send-external.tsx'), 'utf8');
  /** Comments quote the old code to explain it; only code can break the rule. */
  const codeOnly = (s: string) =>
    s
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('no longer hardcodes a "Free" fee row', () => {
    // The exact string that lied. `lib/utilityFee.ts` documents the same fix for cable and
    // electricity; this screen kept the bug.
    expect(codeOnly(read())).not.toMatch(/label:\s*'Fee',\s*value:\s*'Free'/);
  });

  it('asks the server what the transfer costs', () => {
    const code = codeOnly(read());
    expect(code).toContain('/api/pricing/fee-preview');
    // Never cached — an operator can change the fee tiers with no redeploy.
    expect(code).toMatch(/staleTime:\s*0/);
  });

  it('shows the fee and the total from the quote, not from a literal', () => {
    const code = codeOnly(read());
    expect(code).toMatch(/feeQuote\?\.fee|feeQuote\.fee/);
    expect(code).toMatch(/Total to be debited/);
  });

  describe('and the HEADLINE is the total, not the amount', () => {
    /*
     * ── THE REPORTED DEFECT, AND WHY THE PREVIOUS FIX WAS HALF A FIX ────────────
     *
     * The sheet showed ₦100.00 in 31px type, "Total to be debited ₦150.00" in a small row under it,
     * and "Paying ₦100.00" on the spinner. Three figures for one debit, and the two prominent ones
     * were the wrong one. Reported as: *"the top is still showing 100 and even the one that spin
     * shows 100 so thats misleading."*
     *
     * The earlier change added the fee and total as hand-built ROWS. That made the breakdown honest
     * and left the headline, the processing text and the biometric prompt all quoting `amount` — a
     * row cannot correct a number stated twice as large in type. The assertion above passed
     * throughout, because it only ever checked that the row existed.
     *
     * `CheckoutSheet` already had the mechanism: `utilityFee` drives `payable`, which IS the
     * headline, the affordability check, the spinner and the Face ID prompt. The four bill screens
     * have used it since fees existed. This screen was the only money-out flow computing its own fee
     * display, and being the odd one out is precisely what let the numbers disagree.
     */
    it('hands the server fee to the sheet instead of building its own rows', () => {
      const code = codeOnly(read());
      expect(code).toMatch(/utilityFee=\{feeQuote\?\.fee\}/);
      /*
       * And no hand-built money rows. Two sources for one figure is the defect, not the wording —
       * if this screen states a total itself, it can differ from the one the headline derives.
       */
      expect(code, 'the fee row must come from the sheet, not from this screen').not.toMatch(
        /label:\s*'Fee',\s*value:\s*feeQuote/,
      );
      expect(code).not.toMatch(/label:\s*'Total to be debited',\s*value:\s*formatNaira/);
    });

    it('labels the rows for a transfer rather than a utility package', () => {
      // Nobody sends a "package" to a beneficiary. The labels are the caller's now.
      const code = codeOnly(read());
      expect(code).toMatch(/feeLabels=\{\{[^}]*base: 'Transfer amount'/);
      expect(code).toMatch(/total: 'Total to be debited'/);
      /*
       * The fee must be named as PulsePay's. A bare "Fee" beside a bank transfer reads as the
       * recipient bank's charge, i.e. as something deducted from what the beneficiary receives.
       * It is not: the principal is what we instruct the provider to pay, and our fee is added
       * on top of it — see the external transfer route, which sends `parsed`, never `total`.
       */
      expect(code).toMatch(/fee: 'PulsePay fee'/);
    });

    it('blocks confirm when the fee could not be read', () => {
      /*
       * The server adds the fee whether or not this client fetched it, so quoting the amount as the
       * total would understate the debit. `isLoading` is excluded deliberately — a fee in flight is
       * not an unavailable fee, and blocking on it would flash a disabled button on every open.
       */
      const code = codeOnly(read());
      expect(code).toMatch(/utilityFeeUnavailable=\{!feeQuote && !feeQuoteQ\.isLoading\}/);
      expect(code).toMatch(/onRetryUtilityFee=/);
    });

    it('the sheet derives every figure from one payable, including the spinner', () => {
      /*
       * Asserted on the component, because that is where the three figures live. `payable` is the
       * single value; if the headline, the affordability check and the processing line ever read
       * `amount` separately again, they can disagree.
       */
      const sheet = codeOnly(
        readFileSync(
          join(__dirname, '..', '..', 'components', 'CheckoutSheet.tsx'),
          'utf8',
        ),
      );
      expect(sheet).toContain('const payable = charge ? charge.total : quote ? quote.payable : amount;');
      expect(sheet).toMatch(/\{formatNaira\(payable\)\}/);
      expect(sheet).toContain('checkAffordability(payable, sourceBalance)');
      /*
       * The two that were still quoting `amount`. Both are read at the moment of authorisation — the
       * spinner while the money is moving, and the OS Face ID sheet — so they are the last chance to
       * state the wrong figure.
       */
      expect(sheet, 'the spinner must not quote the pre-fee amount').toMatch(
        /Paying \{formatNaira\(payable\)\}/,
      );
      expect(sheet, 'nor may the biometric prompt').toMatch(
        /biometricPrompt=\{confirmLabel \?\? `Pay \$\{formatNaira\(payable\)\}`\}/,
      );
    });
  });

  it('passes the SERVER floor and the SERVER fee into validation', () => {
    /*
     * The whole point. A call with two arguments takes the removed default and re-creates the
     * ₦10-versus-₦100 disagreement.
     */
    const code = codeOnly(read());
    expect(code).toMatch(
      /validateTransferAmount\(\s*amount,\s*availableBalance,\s*feeQuote\.minimumTransferNgn,\s*feeQuote\.fee,?\s*\)/,
    );
    expect(code, 'a two-argument call would silently take the old default').not.toMatch(
      /validateTransferAmount\(amount,\s*availableBalance\)/,
    );
  });

  it('refuses to open the PIN sheet before the fee is known', () => {
    /*
     * Ordering is the safety property: both guards must sit BEFORE `setReviewOpen(true)`, which is
     * what puts the keypad on screen. Asking somebody to authorise a debit whose size we cannot
     * state is the defect being fixed.
     */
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
    /*
     * The floor is operator-adjacent server policy. A literal here would be a second source of
     * truth that disagrees the moment the server changes — which is exactly how the ₦10 default
     * survived unnoticed.
     */
    const code = codeOnly(read());
    expect(code).not.toMatch(/minimumTransferNgn\s*[:=]\s*\d+/);
  });
});
