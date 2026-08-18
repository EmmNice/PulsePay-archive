import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  base64Length,
  buildTier2Documents,
  decodedByteLength,
  emptyTier2Draft,
  isIsoDate,
  isTier2Complete,
  missingImages,
  nextStep,
  previousStep,
  requiresExpiry,
  stepNumber,
  tier2MilestoneState,
  TIER2_IMAGE_FIELDS,
  TIER2_IMAGE_SPEC,
  TIER2_STEPS,
  TIER2_TOTAL_MAX_BYTES,
  totalImageBytes,
  validateTier2Step,
  type CapturedImage,
  type Tier2Draft,
} from '../kycTier2';

const NOW = new Date('2026-08-18T12:00:00.000Z');

const img = (bytes = 1000): CapturedImage => ({
  uri: 'file:///x.jpg',
  base64: 'AAAA',
  bytes,
});

function completeDraft(over: Partial<Tier2Draft> = {}): Tier2Draft {
  return {
    ...emptyTier2Draft('1'),
    idNumber: '12345678901',
    idIssueDate: '2020-01-15',
    houseNumber: '14B',
    streetName: 'Adeola Odeku Street',
    nearestLandmark: 'Opposite Zenith Bank',
    city: 'Victoria Island',
    state: 'Lagos',
    localGovernment: 'Eti Osa',
    pep: 'false',
    images: {
      userPhoto: img(),
      idCardFront: img(),
      idCardBack: img(),
      customerSignature: img(),
      utilityBill: img(),
    },
    ...over,
  };
}

/**
 * The provider adapter is the authority on which fields are mandatory. If someone
 * adds a required field there, this test fails until the mobile bundle carries it —
 * which is the whole point: a silent mismatch is what broke Tier 2 originally.
 */
describe('9PSB contract alignment', () => {
  const adapter = readFileSync(
    join(__dirname, '..', '..', '..', 'api-server', 'src', 'payment', 'adapters', 'PsbAdapter.ts'),
    'utf8',
  );

  /*
   * Only the UNCONDITIONAL array literal. The adapter then conditionally pushes
   * `idExpiryDate` (non-NIN only) and `proofOfAddressVerification` (tier 3 only);
   * those are asserted separately below, because a NIN draft must NOT carry an
   * expiry and tier 3's proof of address belongs to the Tier 3 screen.
   */
  const requiredBlock = adapter.slice(
    adapter.indexOf('const required: Array<[string, unknown]> = ['),
    adapter.indexOf('if (idType !== "1")'),
  );

  it('finds the adapter requirement list', () => {
    expect(requiredBlock.length).toBeGreaterThan(100);
  });

  it('sends every unconditionally mandatory field the adapter checks', () => {
    const names = [...requiredBlock.matchAll(/\["(\w+)",/g)].map((m) => m[1]);
    // Sanity: the adapter really does demand a long list, not one field.
    expect(names.length).toBeGreaterThanOrEqual(14);

    const docs = buildTier2Documents(completeDraft()) as unknown as Record<string, unknown>;
    for (const field of names) {
      expect(docs[field], `documents.${field} must be sent`).toBeTruthy();
    }
  });

  it('satisfies the conditional idExpiryDate requirement for non-NIN documents', () => {
    // The adapter pushes idExpiryDate only when idType !== "1".
    expect(adapter).toContain('required.push(["idExpiryDate", d.idExpiryDate]);');
    const passport = buildTier2Documents(
      completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '2030-01-01' }),
    );
    expect(passport.idExpiryDate).toBe('2030-01-01');
  });

  it('covers the five base64 image fields the provider expects', () => {
    // psb-waas.ts marks exactly these as `// base64` on WalletUpgradeParams.
    expect([...TIER2_IMAGE_FIELDS]).toEqual([
      'userPhoto',
      'idCardFront',
      'idCardBack',
      'customerSignature',
      'utilityBill',
    ]);
    for (const f of TIER2_IMAGE_FIELDS) {
      expect(TIER2_IMAGE_SPEC[f].label).toBeTruthy();
    }
  });
});

describe('requiresExpiry', () => {
  it('is false for NIN only', () => {
    expect(requiresExpiry('1')).toBe(false);
    for (const t of ['2', '3', '4']) expect(requiresExpiry(t), t).toBe(true);
  });
});

describe('isIsoDate', () => {
  it('accepts real YYYY-MM-DD dates', () => {
    expect(isIsoDate('2026-02-28')).toBe(true);
  });
  it('rejects malformed and impossible dates', () => {
    for (const bad of ['', '2026-2-8', '18-08-2026', '2026-02-31', 'nope']) {
      expect(isIsoDate(bad), bad).toBe(false);
    }
  });
});

describe('validateTier2Step — document', () => {
  it('requires an 11-digit NIN', () => {
    const e = validateTier2Step('document', completeDraft({ idNumber: '123' }), NOW).errors;
    expect(e.idNumber).toContain('11 digits');
  });
  it('accepts an alphanumeric non-NIN number', () => {
    const d = completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '2030-01-01' });
    expect(validateTier2Step('document', d, NOW).valid).toBe(true);
  });
  it('rejects a future issue date', () => {
    const e = validateTier2Step('document', completeDraft({ idIssueDate: '2027-01-01' }), NOW).errors;
    expect(e.idIssueDate).toContain('future');
  });
  it('requires an expiry date for non-NIN types', () => {
    const d = completeDraft({ idType: '2', idNumber: 'ABC12345', idExpiryDate: '' });
    expect(validateTier2Step('document', d, NOW).errors.idExpiryDate).toBeDefined();
  });
  it('rejects an already-expired document', () => {
    const d = completeDraft({ idType: '2', idNumber: 'ABC12345', idExpiryDate: '2020-01-01' });
    expect(validateTier2Step('document', d, NOW).errors.idExpiryDate).toContain('expired');
  });
  it('does not ask a NIN for an expiry date', () => {
    const d = completeDraft({ idType: '1', idExpiryDate: '' });
    expect(validateTier2Step('document', d, NOW).valid).toBe(true);
  });
});

describe('validateTier2Step — photos', () => {
  it('names the images that are missing', () => {
    const d = completeDraft({ images: { userPhoto: img() } });
    const e = validateTier2Step('photos', d, NOW).errors;
    expect(e.images).toContain('ID card — front');
    expect(e.images).not.toContain('Your photo');
  });
  it('passes when all five are attached', () => {
    expect(validateTier2Step('photos', completeDraft(), NOW).valid).toBe(true);
  });
  it('rejects a payload over the total budget', () => {
    const big = img(TIER2_TOTAL_MAX_BYTES);
    const d = completeDraft({
      images: {
        userPhoto: big,
        idCardFront: big,
        idCardBack: big,
        customerSignature: big,
        utilityBill: big,
      },
    });
    expect(validateTier2Step('photos', d, NOW).errors.images).toContain('too large');
  });
});

describe('validateTier2Step — address & declaration', () => {
  it('requires every 9PSB address part', () => {
    const e = validateTier2Step('address', emptyTier2Draft(), NOW).errors;
    for (const k of ['houseNumber', 'streetName', 'nearestLandmark', 'city', 'state', 'localGovernment'] as const) {
      expect(e[k], k).toBeDefined();
    }
  });
  it('accepts a filled address', () => {
    expect(validateTier2Step('address', completeDraft(), NOW).valid).toBe(true);
  });
  it('requires a PEP answer of exactly true or false', () => {
    expect(validateTier2Step('declaration', completeDraft({ pep: '' }), NOW).errors.pep).toBeDefined();
    expect(validateTier2Step('declaration', completeDraft({ pep: 'true' }), NOW).valid).toBe(true);
  });
});

describe('review step / isTier2Complete', () => {
  it('aggregates errors from every earlier step', () => {
    const e = validateTier2Step('review', emptyTier2Draft(), NOW).errors;
    expect(e.idNumber).toBeDefined();
    expect(e.images).toBeDefined();
    expect(e.houseNumber).toBeDefined();
  });
  it('is complete for a fully filled draft', () => {
    expect(isTier2Complete(completeDraft(), NOW)).toBe(true);
  });
  it('is incomplete when one photo is dropped', () => {
    const d = completeDraft();
    delete d.images.utilityBill;
    expect(isTier2Complete(d, NOW)).toBe(false);
  });
});

describe('buildTier2Documents', () => {
  it('trims text and carries the base64 images', () => {
    const docs = buildTier2Documents(
      completeDraft({ houseNumber: '  14B  ', streetName: '  Adeola  ' }),
    );
    expect(docs.houseNumber).toBe('14B');
    expect(docs.streetName).toBe('Adeola');
    expect(docs.userPhoto).toBe('AAAA');
    expect(docs.pep).toBe('false');
  });

  it('omits idExpiryDate for a NIN and includes it otherwise', () => {
    const nin = buildTier2Documents(completeDraft({ idType: '1', idExpiryDate: '2030-01-01' }));
    expect(nin.idExpiryDate).toBeUndefined();

    const passport = buildTier2Documents(
      completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '2030-01-01' }),
    );
    expect(passport.idExpiryDate).toBe('2030-01-01');
  });

  it('omits placeOfBirth when blank rather than sending an empty string', () => {
    expect(buildTier2Documents(completeDraft()).placeOfBirth).toBeUndefined();
    expect(buildTier2Documents(completeDraft({ placeOfBirth: 'Enugu' })).placeOfBirth).toBe('Enugu');
  });
});

describe('payload size helpers', () => {
  it('base64Length grows by 4/3', () => {
    expect(base64Length(3)).toBe(4);
    expect(base64Length(3000)).toBe(4000);
  });
  it('decodedByteLength accounts for padding and data URLs', () => {
    expect(decodedByteLength('QUJD')).toBe(3);          // "ABC"
    expect(decodedByteLength('QUI=')).toBe(2);          // "AB"
    expect(decodedByteLength('data:image/jpeg;base64,QUJD')).toBe(3);
    expect(decodedByteLength('')).toBe(0);
  });
  it('totals only attached images', () => {
    expect(totalImageBytes({ userPhoto: img(500), idCardFront: img(250) })).toBe(750);
    expect(totalImageBytes({})).toBe(0);
  });
  it('missingImages preserves presentation order', () => {
    expect(missingImages({ idCardFront: img() })).toEqual([
      'userPhoto',
      'idCardBack',
      'customerSignature',
      'utilityBill',
    ]);
  });
});

describe('step navigation', () => {
  it('walks forward and back without running off either end', () => {
    expect(nextStep('document')).toBe('photos');
    expect(nextStep('review')).toBe('review');
    expect(previousStep('photos')).toBe('document');
    expect(previousStep('document')).toBe('document');
  });
  it('numbers steps from 1', () => {
    expect(stepNumber('document')).toBe(1);
    expect(stepNumber('review')).toBe(TIER2_STEPS.length);
  });
});



/**
 * The Tier 2 milestone state.
 *
 * 9PSB reviews a Tier 2 upgrade asynchronously, so PENDING is a state a customer
 * genuinely sits in. Both clients previously derived this from `ninVerified` alone
 * and ignored `identityStatus`, so an upgrade under review looked identical to one
 * never started — a tappable step, inviting a duplicate submission — and a declined
 * upgrade gave no signal at all.
 */
describe('tier2MilestoneState', () => {
  it('is locked until Tier 1 is done', () => {
    expect(tier2MilestoneState({ kycTier: 0 })).toBe('locked');
    expect(tier2MilestoneState({ kycTier: 0, identityStatus: 'PENDING' })).toBe('locked');
    expect(tier2MilestoneState(null)).toBe('locked');
  });

  it('is actionable once the BVN is verified and nothing is in flight', () => {
    expect(tier2MilestoneState({ kycTier: 1 })).toBe('action');
    expect(tier2MilestoneState({ bvnVerified: true })).toBe('action');
  });

  it('is pending while the provider is reviewing', () => {
    expect(tier2MilestoneState({ kycTier: 1, identityStatus: 'PENDING' })).toBe('pending');
    // Case-insensitive: the column is written in a few different cases.
    expect(tier2MilestoneState({ kycTier: 1, identityStatus: 'pending' })).toBe('pending');
  });

  it('is rejected when the provider declined', () => {
    expect(tier2MilestoneState({ kycTier: 1, identityStatus: 'FAILED' })).toBe('rejected');
  });

  it('is verified once the tier is actually granted', () => {
    expect(tier2MilestoneState({ kycTier: 2 })).toBe('verified');
    expect(tier2MilestoneState({ kycTier: 1, ninVerified: true })).toBe('verified');
    // Verified wins over a stale PENDING left on the row.
    expect(tier2MilestoneState({ kycTier: 2, identityStatus: 'PENDING' })).toBe('verified');
  });

  it('never reports verified merely because a review is open', () => {
    // The whole point: pending must not read as done.
    for (const s of ['PENDING', 'pending', 'FAILED']) {
      expect(tier2MilestoneState({ kycTier: 1, identityStatus: s })).not.toBe('verified');
    }
  });
});
