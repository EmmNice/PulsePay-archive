import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  base64CharLength,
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
  scaledDimensions,
  stepNumber,
  tier2MilestoneState,
  withinProviderImageLimit,
  PSB_IMAGE_MAX_BASE64_CHARS,
  TIER2_COMPRESSION_LADDER,
  TIER2_IMAGE_FIELDS,
  TIER2_IMAGE_MAX_BYTES,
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
  /*
   * Bounded by the array literal's own closing bracket, NOT by whatever statement
   * happens to follow it.
   *
   * This previously ended at the literal string `if (idType !== "1")`. When that line
   * was refactored to read `requiresExpiry` from the shared id-type table, `indexOf`
   * returned -1, `slice(start, -1)` ran to the end of the file, and the block then
   * included the CONDITIONAL pushes. `idExpiryDate` was read as unconditionally
   * mandatory and a NIN draft — which correctly carries no expiry — started failing.
   * A test in the mobile package broke because of an edit to the api-server, and the
   * failure named the wrong thing entirely.
   */
  const requiredStart = adapter.indexOf('const required: Array<[string, unknown]> = [');
  const requiredBlock = adapter.slice(
    requiredStart,
    adapter.indexOf('\n    ];', requiredStart),
  );

  it('finds the adapter requirement list', () => {
    expect(requiredStart).toBeGreaterThan(-1);
    expect(requiredBlock.length).toBeGreaterThan(100);
    /*
     * Proves the slice is bounded to the UNCONDITIONAL literal. Both of these are
     * pushed conditionally after it, so their presence here would mean the anchor has
     * drifted again — and this assertion says so directly, instead of the confusing
     * downstream failure that "idExpiryDate must be sent".
     */
    expect(requiredBlock).not.toContain('idExpiryDate');
    expect(requiredBlock).not.toContain('proofOfAddressVerification');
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


/**
 * 9PSB's per-image base64 limit.
 *
 * ## The defect these pin
 *
 * 9PSB, in writing: *"if you are using Base64 to pass the image, the character length
 * should not exceed 100,000 characters."*
 *
 * The per-image ceiling here was previously a locally-invented 1,600,000 decoded
 * bytes, reasoned from our own 12 MB JSON body limit rather than from anything the
 * provider said. That is ~2,133,336 base64 characters — 21x over. Every image that
 * passed validation in either client was far too large for 9PSB.
 *
 * It survived a successful live sandbox round-trip because that used a 772-byte JPEG
 * fixture, about 1,030 characters. An asset three orders of magnitude smaller than a
 * real photo exercised the field plumbing and nothing about the size limit.
 */
describe("9PSB's base64 image limit", () => {
  it('is the number 9PSB stated, in the unit they stated it in', () => {
    expect(PSB_IMAGE_MAX_BASE64_CHARS).toBe(100_000);
  });

  it('derives the byte ceiling so the two cannot disagree', () => {
    // base64 carries 3 bytes per 4 characters.
    expect(TIER2_IMAGE_MAX_BYTES).toBe(75_000);
    // The round trip that actually matters: an image at the byte ceiling must encode
    // within the character limit, or the ceiling is a lie.
    expect(base64Length(TIER2_IMAGE_MAX_BYTES)).toBeLessThanOrEqual(PSB_IMAGE_MAX_BASE64_CHARS);
  });

  it('derives the total budget from the per-image rule', () => {
    expect(TIER2_TOTAL_MAX_BYTES).toBe(TIER2_IMAGE_FIELDS.length * TIER2_IMAGE_MAX_BYTES);
  });

  it('counts characters, ignoring any data: URL prefix', () => {
    expect(base64CharLength('QUJD')).toBe(4);
    expect(base64CharLength('data:image/jpeg;base64,QUJD')).toBe(4);
    expect(base64CharLength('')).toBe(0);
    expect(base64CharLength(undefined as unknown as string)).toBe(0);
  });

  it('accepts exactly the limit and rejects one character more', () => {
    expect(withinProviderImageLimit('a'.repeat(PSB_IMAGE_MAX_BASE64_CHARS))).toBe(true);
    expect(withinProviderImageLimit('a'.repeat(PSB_IMAGE_MAX_BASE64_CHARS + 1))).toBe(false);
  });

  it('rejects an image at the old invented ceiling — the actual regression', () => {
    // 1.6 MB was previously accepted by both clients. It must not be now.
    const atOldCeiling = 'a'.repeat(base64Length(1_600_000));
    expect(withinProviderImageLimit(atOldCeiling)).toBe(false);
    // And the old ceiling really was ~21x over, which is why nothing fit.
    expect(base64Length(1_600_000) / PSB_IMAGE_MAX_BASE64_CHARS).toBeGreaterThan(20);
  });

  it('measures the 772-byte fixture as nowhere near the limit', () => {
    // Why the live round-trip could not have caught this.
    expect(base64Length(772)).toBeLessThan(PSB_IMAGE_MAX_BASE64_CHARS / 50);
  });
});

describe('compression ladder', () => {
  it('steps down on both axes, so each rung is strictly smaller', () => {
    for (let i = 1; i < TIER2_COMPRESSION_LADDER.length; i++) {
      const prev = TIER2_COMPRESSION_LADDER[i - 1]!;
      const step = TIER2_COMPRESSION_LADDER[i]!;
      expect(step.maxEdge).toBeLessThan(prev.maxEdge);
      expect(step.quality).toBeLessThan(prev.quality);
    }
  });

  it('uses valid JPEG quality values throughout', () => {
    for (const step of TIER2_COMPRESSION_LADDER) {
      expect(step.quality).toBeGreaterThan(0);
      expect(step.quality).toBeLessThanOrEqual(1);
      expect(step.maxEdge).toBeGreaterThan(0);
    }
  });

  it('ends small enough to plausibly fit, but still legible', () => {
    const last = TIER2_COMPRESSION_LADDER[TIER2_COMPRESSION_LADDER.length - 1]!;
    expect(last.maxEdge).toBeLessThanOrEqual(600);
    // An ID card below ~300px is not readable, and a soft image beats a rejection.
    expect(last.maxEdge).toBeGreaterThanOrEqual(300);
  });
});

describe('scaledDimensions', () => {
  it('never scales up', () => {
    expect(scaledDimensions(400, 300, 1400)).toEqual({ width: 400, height: 300 });
  });

  it('bounds the longest edge and preserves the aspect ratio', () => {
    // Landscape: width is the long edge.
    expect(scaledDimensions(4000, 3000, 1000)).toEqual({ width: 1000, height: 750 });
    // Portrait: height is, and the same rule has to apply.
    expect(scaledDimensions(3000, 4000, 1000)).toEqual({ width: 750, height: 1000 });
  });

  it('never returns a zero dimension', () => {
    // A 0 dimension throws in both canvas and ImageManipulator, so an extreme
    // panorama must clamp to 1 rather than round down to nothing.
    const r = scaledDimensions(10_000, 5, 440);
    expect(r.height).toBeGreaterThanOrEqual(1);
    expect(r.width).toBe(440);
  });

  it('survives a missing or nonsense source size', () => {
    // ImagePicker assets can arrive without width/height; 0 must not produce NaN.
    expect(scaledDimensions(0, 0, 900)).toEqual({ width: 1, height: 1 });
    expect(scaledDimensions(NaN, NaN, 900)).toEqual({ width: 1, height: 1 });
  });
});
