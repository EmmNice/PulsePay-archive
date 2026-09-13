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
    /*
     * Added when the residence step began requiring a postcode. Without it this fixture stopped
     * describing a complete draft, and every test built on it failed on `residence` — including
     * several that were about the identity step and only used this helper to get a valid
     * baseline.
     *
     * 101241 is Victoria Island, so the fixture stays internally consistent with the city and
     * state above. It is NOT forwarded to 9PSB — `buildTier2Documents` deliberately omits it,
     * which the assertion on the exact §6a key set below relies on.
     */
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
const requiredBlock = adapter.slice(requiredStart, adapter.indexOf('\n    ];', requiredStart));

/** The names 9PSB demands unconditionally, read from the adapter rather than retyped. */
const ADAPTER_REQUIRED = [...requiredBlock.matchAll(/\["(\w+)",/g)].map((m) => m[1]!);

/**
 * The provider adapter is the authority on which fields are mandatory. If someone
 * adds a required field there, this test fails until the mobile bundle carries it —
 * which is the whole point: a silent mismatch is what broke Tier 2 originally.
 */
describe('9PSB contract alignment', () => {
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
    // Sanity: the adapter really does demand a long list, not one field.
    expect(ADAPTER_REQUIRED.length).toBeGreaterThanOrEqual(14);

    const docs = buildTier2Documents(completeDraft()) as unknown as Record<string, unknown>;
    for (const field of ADAPTER_REQUIRED) {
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

/**
 * The wizard's shape.
 *
 * The steps were `document → photos → address → declaration → review`, split along the
 * sections of the 9PSB payload. A customer reported the count: "NIN verification should
 * be one step not 4 … I thought it NIN other ID and Utility?" — `declaration` was one
 * radio group and `review` collected nothing.
 *
 * These pin the regrouping so it cannot quietly grow back to five.
 */
describe('the three steps', () => {
  it('is exactly three, in the customer-facing order', () => {
    expect(TIER2_STEPS.length).toBe(3);
    expect([...TIER2_STEPS]).toEqual(['identity', 'selfie', 'residence']);
  });

  it('no longer has a step that collects nothing, or one that is a single question', () => {
    // The two that did not earn a screen. `review`'s summary now sits above submit on
    // `residence`, and the PEP question is validated there too.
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
    // An image on no step would be collected by no screen and then rejected by 9PSB;
    // an image on two steps would be asked for twice.
    const assigned = TIER2_STEPS.flatMap((s) => [...TIER2_STEP_IMAGES[s]]);
    expect([...assigned].sort()).toEqual([...TIER2_IMAGE_FIELDS].sort());
    expect(new Set(assigned).size).toBe(assigned.length);
  });
});

/**
 * The screen itself, read as source.
 *
 * The rules above are unit-testable without a device, but "which step renders which
 * capture card" is not a rule — it is what the screen does. The regression that matters
 * is a screen that stops rendering part of the bundle: the validator would still demand
 * the field, the customer would have no way to supply it, and submit would be stuck with
 * no visible cause.
 */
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
    // All five on one step would be the old "Photos" screen returning.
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
    // Preserved from the fix that removed the duplicate: ScreenHeader owns back.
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

  /*
   * ── The NIN is required whichever document is uploaded ────────────────────
   *
   * Measured against 9PSB's sandbox on 2026-09-13: a complete §6a bundle with `nin: ""` is refused
   * `responseCode 96 "nin is required"`, and the identical request with the NIN populated is
   * accepted. So the three non-NIN documents were unusable — the picker offered them and the
   * provider rejected every one.
   *
   * Caught on the identity step rather than at submission on purpose: the provider's refusal arrives
   * only after four document photographs and a selfie, and losing that work to a field we could have
   * asked for on the first screen is the failure worth preventing.
   */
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
    // The eleven digits are already in idNumber. Asking twice on one screen is its own defect.
    expect(requiresSeparateNin('1')).toBe(false);
    const d = completeDraft({ idType: '1', idNumber: '22112233445', nin: '' });
    expect(validateTier2Step('identity', d, NOW).errors.nin).toBeUndefined();
  });

  it('resolves which field carries the NIN', () => {
    // One resolver, so the two clients and the server cannot disagree about it.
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
    // The Continue button must reflect this screen only — the selfie has not been
    // asked for yet.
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

/**
 * The total-bytes budget is a property of the whole request, so it is checked on every
 * step that can add an image rather than on one former `photos` screen.
 */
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

/**
 * What the `review` step's aggregate check was for, and the reason removing that screen
 * is safe: the gate was never the page, it was this.
 */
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

/**
 * The regrouping did not drop a field the provider requires.
 *
 * This is the test that matters most. Moving fourteen mandatory fields and five images
 * from five screens onto three is exactly the kind of edit in which one quietly ends up
 * on no screen at all — and the symptom would not be a failing form, it would be 9PSB
 * rejecting the upgrade with "Missing required document fields", which is the original
 * bug returning by a different route.
 *
 * The table is keyed by the adapter's own field names, and a test below asserts it
 * covers exactly what the adapter demands — so adding a requirement there fails here
 * until some step is made responsible for collecting it.
 */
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
    // No field the provider wants is unowned, and no owner is invented.
    expect(Object.keys(OWNERS).sort()).toEqual([...ADAPTER_REQUIRED].sort());
  });

  for (const [field, { step: owner, blank }] of Object.entries(OWNERS)) {
    it(`${field} is validated by ${owner}, and by no other step`, () => {
      const d = completeDraft();
      blank(d);
      const failing = TIER2_STEPS.filter((s) => !validateTier2Step(s, d, NOW).valid);
      // Exactly one: a field on two steps is asked for twice, a field on none is
      // asked for never and then rejected by 9PSB.
      expect(failing).toEqual([owner]);
    });
  }

  it('idExpiryDate is validated by identity, for the types that expire', () => {
    // Conditional at the adapter (§6a: "Mandatory, Optional for NIN"), so it is not in
    // OWNERS — but it still has to belong to exactly one step.
    const d = completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '' });
    const failing = TIER2_STEPS.filter((s) => !validateTier2Step(s, d, NOW).valid);
    expect(failing).toEqual(['identity']);
  });

  it('is incomplete when any single mandatory field is missing', () => {
    // The one that proves nothing was silently dropped in the regrouping.
    for (const [field, { blank }] of Object.entries(OWNERS)) {
      const d = completeDraft();
      blank(d);
      expect(isTier2Complete(d, NOW), `${field} must be mandatory`).toBe(false);
    }
    // And the conditional one, for a document that does expire.
    const passport = completeDraft({ idType: '4', idNumber: 'A01234567', idExpiryDate: '' });
    expect(isTier2Complete(passport, NOW)).toBe(false);
  });

  it('still sends every mandatory field after the regrouping', () => {
    // Belt and braces: the payload builder is unchanged, and must stay that way.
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

/**
 * Navigation is derived from `TIER2_STEPS`, so it followed the regrouping without being
 * touched. These assert that it actually did — a hard-coded step name left behind in
 * either helper would strand the customer.
 */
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
    // Three "Continue" taps must cover the wizard — if a step were unreachable, its
    // fields would never be collected.
    const walked: string[] = [TIER2_STEPS[0]!];
    while (nextStep(walked[walked.length - 1] as never) !== walked[walked.length - 1]) {
      walked.push(nextStep(walked[walked.length - 1] as never));
    }
    expect(walked).toEqual([...TIER2_STEPS]);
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
