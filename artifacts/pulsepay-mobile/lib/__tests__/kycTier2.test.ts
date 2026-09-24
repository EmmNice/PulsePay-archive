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
  requiresSeparateNin,
  ninForUpgrade,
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
  TIER2_STEP_IMAGES,
  TIER2_STEP_LABELS,
  TIER2_TOTAL_MAX_BYTES,
  totalImageBytes,
  validateTier2All,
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
    postalCode: '101241',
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

const adapter = readFileSync(
  join(__dirname, '..', '..', '..', 'api-server', 'src', 'payment', 'adapters', 'PsbAdapter.ts'),
  'utf8',
);

const requiredStart = adapter.indexOf('const required: Array<[string, unknown]> = [');
const requiredBlock = adapter.slice(requiredStart, adapter.indexOf('\n    ];', requiredStart));

const ADAPTER_REQUIRED = [...requiredBlock.matchAll(/\["(\w+)",/g)].map((m) => m[1]!);

describe('9PSB contract alignment', () => {
  it('finds the adapter requirement list', () => {
    expect(requiredStart).toBeGreaterThan(-1);
    expect(requiredBlock.length).toBeGreaterThan(100);
    expect(requiredBlock).not.toContain('idExpiryDate');
    expect(requiredBlock).not.toContain('proofOfAddressVerification');
  });

  it('sends every unconditionally mandatory field the adapter checks', () => {
    expect(ADAPTER_REQUIRED.length).toBeGreaterThanOrEqual(14);

    const docs = buildTier2Documents(completeDraft()) as unknown as Record<string, unknown>;
    for (const field of ADAPTER_REQUIRED) {
      expect(docs[field], `documents.${field} must be sent`).toBeTruthy();
    }
  });

  it('satisfies the conditional idExpiryDate requirement for non-NIN documents', () => {
    expect(adapter).toContain('required.push(["idExpiryDate", d.idExpiryDate]);');
    const passport = buildTier2Documents(
      completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '2030-01-01' }),
    );
    expect(passport.idExpiryDate).toBe('2030-01-01');
  });

  it('covers the five base64 image fields the provider expects', () => {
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

describe('the three steps', () => {
  it('is exactly three, in the customer-facing order', () => {
    expect(TIER2_STEPS.length).toBe(3);
    expect([...TIER2_STEPS]).toEqual(['identity', 'selfie', 'residence']);
  });

  it('no longer has a step that collects nothing, or one that is a single question', () => {
    expect([...TIER2_STEPS]).not.toContain('review');
    expect([...TIER2_STEPS]).not.toContain('declaration');
    expect(validateTier2Step('residence', completeDraft({ pep: '' }), NOW).errors.pep).toBeDefined();
  });

  it('labels every step in the words the customer used', () => {
    for (const s of TIER2_STEPS) {
      expect(TIER2_STEP_LABELS[s], s).toBeTruthy();
    }
    expect(TIER2_STEP_LABELS.identity).toBe('Your ID');
    expect(TIER2_STEP_LABELS.selfie).toBe('Your photo');
    expect(TIER2_STEP_LABELS.residence).toBe('Where you live');
  });

  it('spreads all five images across the steps, once each', () => {
    const assigned = TIER2_STEPS.flatMap((s) => [...TIER2_STEP_IMAGES[s]]);
    expect([...assigned].sort()).toEqual([...TIER2_IMAGE_FIELDS].sort());
    expect(new Set(assigned).size).toBe(assigned.length);
  });
});

describe('the mobile screen renders the three steps', () => {
  const screen = readFileSync(join(__dirname, '..', '..', 'app', 'kyc', 'identity.tsx'), 'utf8');

  it('has a branch for each step and none for the two that were dropped', () => {
    for (const s of TIER2_STEPS) {
      expect(screen, `step "${s}" must render`).toContain(`step === '${s}'`);
    }
    expect(screen).not.toContain("step === 'review'");
    expect(screen).not.toContain("step === 'declaration'");
    expect(screen).not.toContain("step === 'photos'");
  });

  it('captures each image on the step that owns it', () => {
    expect(screen).toContain('TIER2_STEP_IMAGES.identity');
    expect(screen).toContain('TIER2_STEP_IMAGES.selfie');
    expect(screen).toContain('TIER2_STEP_IMAGES.residence');
    expect(screen).not.toContain('TIER2_IMAGE_FIELDS.map');
  });

  it('shows the summary above the submit button rather than on its own screen', () => {
    const summaryAt = screen.indexOf('<SubmitSummary');
    const submitAt = screen.indexOf("title=\"Submit for verification\"");
    expect(summaryAt).toBeGreaterThan(-1);
    expect(summaryAt).toBeLessThan(submitAt);
  });

  it('derives the rail and the submit step from TIER2_STEPS', () => {
    expect(screen).toContain('TIER2_STEPS.map');
    expect(screen).toContain('step === TIER2_STEPS[TIER2_STEPS.length - 1]');
    expect(screen).toContain('if (step === TIER2_STEPS[0])');
  });

  it('keeps one back control — the header chevron, not a button in the form', () => {
    expect(screen).toContain('onBack={goBack}');
    expect(screen).not.toMatch(/title="Back"/);
  });

  it('gates submit on the whole bundle, not on the visible step', () => {
    expect(screen).toContain('isTier2Complete(draft)');
  });
});

describe('validateTier2Step — identity', () => {
  it('requires an 11-digit NIN', () => {
    const e = validateTier2Step('identity', completeDraft({ idNumber: '123' }), NOW).errors;
    expect(e.idNumber).toContain('11 digits');
  });
  it('accepts an alphanumeric non-NIN number, with the NIN alongside it', () => {
    const d = completeDraft({
      idType: '4',
      idNumber: 'A01234567',
      idExpiryDate: '2030-01-01',
      nin: '22112233445',
    });
    expect(validateTier2Step('identity', d, NOW).valid).toBe(true);
  });

  it('requires the NIN as well when the document is not a NIN', () => {
    for (const idType of ['2', '3', '4']) {
      const d = completeDraft({ idType, idNumber: 'A01234567', idExpiryDate: '2030-01-01', nin: '' });
      const { valid, errors } = validateTier2Step('identity', d, NOW);
      expect(valid, `idType ${idType} must not pass without a NIN`).toBe(false);
      expect(errors.nin).toBeDefined();
    }
  });

  it('checks the length of that NIN', () => {
    const d = completeDraft({ idType: '2', idNumber: 'FKJ12345AA12', idExpiryDate: '2030-01-01', nin: '221' });
    expect(validateTier2Step('identity', d, NOW).errors.nin).toContain('11 digits');
  });

  it('does not ask for a separate NIN when the document IS the NIN', () => {
    expect(requiresSeparateNin('1')).toBe(false);
    const d = completeDraft({ idType: '1', idNumber: '22112233445', nin: '' });
    expect(validateTier2Step('identity', d, NOW).errors.nin).toBeUndefined();
  });

  it('resolves which field carries the NIN', () => {
    expect(ninForUpgrade({ idType: '1', idNumber: '22112233445', nin: '' })).toBe('22112233445');
    expect(ninForUpgrade({ idType: '3', idNumber: '90F5B1C2D3', nin: '22112233445' })).toBe('22112233445');
  });
  it('rejects a future issue date', () => {
    const e = validateTier2Step('identity', completeDraft({ idIssueDate: '2027-01-01' }), NOW).errors;
    expect(e.idIssueDate).toContain('future');
  });
  it('requires an expiry date for non-NIN types', () => {
    const d = completeDraft({ idType: '2', idNumber: 'ABC12345', idExpiryDate: '' });
    expect(validateTier2Step('identity', d, NOW).errors.idExpiryDate).toBeDefined();
  });
  it('rejects an already-expired document', () => {
    const d = completeDraft({ idType: '2', idNumber: 'ABC12345', idExpiryDate: '2020-01-01' });
    expect(validateTier2Step('identity', d, NOW).errors.idExpiryDate).toContain('expired');
  });
  it('does not ask a NIN for an expiry date', () => {
    const d = completeDraft({ idType: '1', idExpiryDate: '' });
    expect(validateTier2Step('identity', d, NOW).valid).toBe(true);
  });
  it('asks for both sides of the card, beside the number they carry', () => {
    const d = completeDraft();
    delete d.images.idCardBack;
    expect(validateTier2Step('identity', d, NOW).errors.images).toContain('ID card — back');
  });
  it('does not complain about photos belonging to a later step', () => {
    const d = completeDraft();
    delete d.images.userPhoto;
    delete d.images.utilityBill;
    expect(validateTier2Step('identity', d, NOW).valid).toBe(true);
  });
});

describe('validateTier2Step — selfie', () => {
  it('names the images that are missing', () => {
    const d = completeDraft();
    delete d.images.userPhoto;
    const e = validateTier2Step('selfie', d, NOW).errors;
    expect(e.images).toContain('Your photo');
    expect(e.images).not.toContain('ID card — front');
  });
  it('passes when the face and signature are attached', () => {
    expect(validateTier2Step('selfie', completeDraft(), NOW).valid).toBe(true);
  });
  it('requires the signature as well as the face', () => {
    const d = completeDraft();
    delete d.images.customerSignature;
    expect(validateTier2Step('selfie', d, NOW).errors.images).toContain('signature');
  });
});

describe('validateTier2Step — residence', () => {
  it('requires every 9PSB address part', () => {
    const e = validateTier2Step('residence', emptyTier2Draft(), NOW).errors;
    for (const k of ['houseNumber', 'streetName', 'nearestLandmark', 'city', 'state', 'localGovernment'] as const) {
      expect(e[k], k).toBeDefined();
    }
  });
  it('accepts a filled address', () => {
    expect(validateTier2Step('residence', completeDraft(), NOW).valid).toBe(true);
  });
  it('requires a PEP answer of exactly true or false', () => {
    expect(validateTier2Step('residence', completeDraft({ pep: '' }), NOW).errors.pep).toBeDefined();
    expect(validateTier2Step('residence', completeDraft({ pep: 'true' }), NOW).valid).toBe(true);
  });
  it('asks for the utility bill beside the address it proves', () => {
    const d = completeDraft();
    delete d.images.utilityBill;
    expect(validateTier2Step('residence', d, NOW).errors.images).toContain('Utility bill');
  });
});

describe('the payload budget survives the regrouping', () => {
  const big = img(TIER2_TOTAL_MAX_BYTES);
  const oversize = completeDraft({
    images: {
      userPhoto: big,
      idCardFront: big,
      idCardBack: big,
      customerSignature: big,
      utilityBill: big,
    },
  });

  it('is enforced on every step that captures an image', () => {
    for (const s of TIER2_STEPS) {
      expect(validateTier2Step(s, oversize, NOW).errors.images, s).toContain('too large');
    }
  });

  it('blocks submission outright', () => {
    expect(isTier2Complete(oversize, NOW)).toBe(false);
  });
});

describe('isTier2Complete / validateTier2All', () => {
  it('aggregates errors from every step, whichever one the customer is on', () => {
    const e = validateTier2All(emptyTier2Draft(), NOW).errors;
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

const OWNERS: Record<string, { step: (typeof TIER2_STEPS)[number]; blank: (d: Tier2Draft) => void }> = {
  idNumber:          { step: 'identity',  blank: (d) => { d.idNumber = ''; } },
  idIssueDate:       { step: 'identity',  blank: (d) => { d.idIssueDate = ''; } },
  idCardFront:       { step: 'identity',  blank: (d) => { delete d.images.idCardFront; } },
  idCardBack:        { step: 'identity',  blank: (d) => { delete d.images.idCardBack; } },
  userPhoto:         { step: 'selfie',    blank: (d) => { delete d.images.userPhoto; } },
  customerSignature: { step: 'selfie',    blank: (d) => { delete d.images.customerSignature; } },
  houseNumber:       { step: 'residence', blank: (d) => { d.houseNumber = ''; } },
  streetName:        { step: 'residence', blank: (d) => { d.streetName = ''; } },
  nearestLandmark:   { step: 'residence', blank: (d) => { d.nearestLandmark = ''; } },
  city:              { step: 'residence', blank: (d) => { d.city = ''; } },
  state:             { step: 'residence', blank: (d) => { d.state = ''; } },
  localGovernment:   { step: 'residence', blank: (d) => { d.localGovernment = ''; } },
  pep:               { step: 'residence', blank: (d) => { d.pep = ''; } },
  utilityBill:       { step: 'residence', blank: (d) => { delete d.images.utilityBill; } },
};

describe('every mandatory 9PSB field is still collected, by exactly one step', () => {
  it('accounts for precisely the unconditional requirement list in the adapter', () => {
    expect(Object.keys(OWNERS).sort()).toEqual([...ADAPTER_REQUIRED].sort());
  });

  for (const [field, { step: owner, blank }] of Object.entries(OWNERS)) {
    it(`${field} is validated by ${owner}, and by no other step`, () => {
      const d = completeDraft();
      blank(d);
      const failing = TIER2_STEPS.filter((s) => !validateTier2Step(s, d, NOW).valid);
      expect(failing).toEqual([owner]);
    });
  }

  it('idExpiryDate is validated by identity, for the types that expire', () => {
    const d = completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '' });
    const failing = TIER2_STEPS.filter((s) => !validateTier2Step(s, d, NOW).valid);
    expect(failing).toEqual(['identity']);
  });

  it('is incomplete when any single mandatory field is missing', () => {
    for (const [field, { blank }] of Object.entries(OWNERS)) {
      const d = completeDraft();
      blank(d);
      expect(isTier2Complete(d, NOW), `${field} must be mandatory`).toBe(false);
    }
    const passport = completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '' });
    expect(isTier2Complete(passport, NOW)).toBe(false);
  });

  it('still sends every mandatory field after the regrouping', () => {
    const docs = buildTier2Documents(completeDraft()) as unknown as Record<string, unknown>;
    for (const field of ADAPTER_REQUIRED) {
      expect(docs[field], `documents.${field} must still be sent`).toBeTruthy();
    }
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
    expect(decodedByteLength('QUJD')).toBe(3);
    expect(decodedByteLength('QUI=')).toBe(2);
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
    expect(nextStep('identity')).toBe('selfie');
    expect(nextStep('selfie')).toBe('residence');
    expect(nextStep('residence')).toBe('residence');
    expect(previousStep('residence')).toBe('selfie');
    expect(previousStep('selfie')).toBe('identity');
    expect(previousStep('identity')).toBe('identity');
  });
  it('numbers steps from 1', () => {
    expect(stepNumber('identity')).toBe(1);
    expect(stepNumber('selfie')).toBe(2);
    expect(stepNumber('residence')).toBe(TIER2_STEPS.length);
    expect(TIER2_STEPS.length).toBe(3);
  });
  it('reaches every step by walking forward from the first', () => {
    const walked: string[] = [TIER2_STEPS[0]!];
    while (nextStep(walked[walked.length - 1] as never) !== walked[walked.length - 1]) {
      walked.push(nextStep(walked[walked.length - 1] as never));
    }
    expect(walked).toEqual([...TIER2_STEPS]);
  });
});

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
    expect(tier2MilestoneState({ kycTier: 1, identityStatus: 'pending' })).toBe('pending');
  });

  it('is rejected when the provider declined', () => {
    expect(tier2MilestoneState({ kycTier: 1, identityStatus: 'FAILED' })).toBe('rejected');
  });

  it('is verified once the tier is actually granted', () => {
    expect(tier2MilestoneState({ kycTier: 2 })).toBe('verified');
    expect(tier2MilestoneState({ kycTier: 1, ninVerified: true })).toBe('verified');
    expect(tier2MilestoneState({ kycTier: 2, identityStatus: 'PENDING' })).toBe('verified');
  });

  it('never reports verified merely because a review is open', () => {
    for (const s of ['PENDING', 'pending', 'FAILED']) {
      expect(tier2MilestoneState({ kycTier: 1, identityStatus: s })).not.toBe('verified');
    }
  });
});

describe("9PSB's base64 image limit", () => {
  it('is the number 9PSB stated, in the unit they stated it in', () => {
    expect(PSB_IMAGE_MAX_BASE64_CHARS).toBe(100_000);
  });

  it('derives the byte ceiling so the two cannot disagree', () => {
    expect(TIER2_IMAGE_MAX_BYTES).toBe(75_000);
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
    const atOldCeiling = 'a'.repeat(base64Length(1_600_000));
    expect(withinProviderImageLimit(atOldCeiling)).toBe(false);
    expect(base64Length(1_600_000) / PSB_IMAGE_MAX_BASE64_CHARS).toBeGreaterThan(20);
  });

  it('measures the 772-byte fixture as nowhere near the limit', () => {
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
    expect(last.maxEdge).toBeGreaterThanOrEqual(300);
  });
});

describe('scaledDimensions', () => {
  it('never scales up', () => {
    expect(scaledDimensions(400, 300, 1400)).toEqual({ width: 400, height: 300 });
  });

  it('bounds the longest edge and preserves the aspect ratio', () => {
    expect(scaledDimensions(4000, 3000, 1000)).toEqual({ width: 1000, height: 750 });
    expect(scaledDimensions(3000, 4000, 1000)).toEqual({ width: 750, height: 1000 });
  });

  it('never returns a zero dimension', () => {
    const r = scaledDimensions(10_000, 5, 440);
    expect(r.height).toBeGreaterThanOrEqual(1);
    expect(r.width).toBe(440);
  });

  it('survives a missing or nonsense source size', () => {
    expect(scaledDimensions(0, 0, 900)).toEqual({ width: 1, height: 1 });
    expect(scaledDimensions(NaN, NaN, 900)).toEqual({ width: 1, height: 1 });
  });
});
