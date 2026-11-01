/**
 * Tier 2 wallet upgrade: the 9PSB WaaS v3.1 §6a document bundle.
 *
 * There is no standalone NIN endpoint at 9PSB. Tier 2 goes through `POST /api/v1/wallet_upgrade`,
 * and `PsbAdapter.upgradeWalletTier` rejects the request locally unless every mandatory field is
 * present: userPhoto, idNumber, idIssueDate, idCardFront, idCardBack, houseNumber, streetName,
 * state, city, localGovernment, pep, customerSignature, utilityBill, nearestLandmark, plus
 * idExpiryDate for every ID type except NIN. placeOfBirth is optional. The five images are base64.
 *
 * The wizard groups these fields into three steps (identity, selfie, residence). No field can be
 * dropped without making Tier 2 impossible. This module has no React dependency so every rule is
 * unit-testable.
 */

/** The five images 9PSB wants, as base64, for a tier 2 upgrade. */
export const TIER2_IMAGE_FIELDS = [
  'userPhoto',
  'idCardFront',
  'idCardBack',
  'customerSignature',
  'utilityBill',
] as const;

export type Tier2ImageField = (typeof TIER2_IMAGE_FIELDS)[number];

/**
 * A captured image, held as base64 because that is the shape the provider takes.
 * `uri` is kept only so the UI can show a preview without re-decoding.
 */
export interface CapturedImage {
  uri: string;
  base64: string;
  /** Decoded byte length, used for the payload budget. */
  bytes: number;
}

/**
 * The whole wizard's state, grouped by the step that collects each field. `images` stays one map;
 * `TIER2_STEP_IMAGES` says which step owns which image.
 */
export interface Tier2Draft {
  idType: string;
  idNumber: string;
  /**
   * The customer's NIN. 9PSB requires it on every Tier 2 upgrade whichever document is used, and
   * returns responseCode 96 "nin is required" without it. When `idType` is '1' this stays empty and
   * the NIN is read from `idNumber`; `ninForUpgrade` resolves which.
   */
  nin: string;
  idIssueDate: string;
  idExpiryDate: string;
  houseNumber: string;
  streetName: string;
  nearestLandmark: string;
  city: string;
  state: string;
  localGovernment: string;
  /**
   * Postcode, required by the card issuer's KYC and not sent to 9PSB.
   *
   * It is kept out of `Tier2Documents` because §6a has no postcode field and an unexpected key could
   * get the upgrade rejected. It travels as a top-level field on our own request instead.
   */
  postalCode: string;
  /** Optional at the provider (§6a), so it gates nothing. */
  placeOfBirth: string;
  /** 'true' | 'false': the politically exposed person declaration. */
  pep: string;
  // Images are spread across all three steps.
  images: Partial<Record<Tier2ImageField, CapturedImage>>;
}

export function emptyTier2Draft(idType = '1'): Tier2Draft {
  return {
    idType,
    idNumber: '',
    nin: '',
    idIssueDate: '',
    idExpiryDate: '',
    houseNumber: '',
    streetName: '',
    nearestLandmark: '',
    city: '',
    state: '',
    localGovernment: '',
    postalCode: '',
    placeOfBirth: '',
    pep: 'false',
    images: {},
  };
}

/** Human labels + guidance for each image, shown on the capture cards. */
export const TIER2_IMAGE_SPEC: Record<
  Tier2ImageField,
  { label: string; help: string; /** Prefer the front camera. */ selfie?: boolean }
> = {
  userPhoto: {
    label: 'Your photo',
    help: 'A clear photo of your face, well lit, no hat or sunglasses.',
    selfie: true,
  },
  idCardFront: {
    label: 'ID card — front',
    help: 'All four corners visible and the text readable.',
  },
  idCardBack: {
    label: 'ID card — back',
    help: 'The reverse of the same document.',
  },
  customerSignature: {
    label: 'Your signature',
    help: 'Sign on plain paper and photograph it, or upload a scan.',
  },
  utilityBill: {
    label: 'Utility bill',
    help: 'Showing your name and address, issued within the last 3 months.',
  },
};

/**
 * The wizard steps, in order. `nextStep`, `previousStep`, `stepNumber` and both step rails derive
 * from this array.
 */
export const TIER2_STEPS = ['identity', 'selfie', 'residence'] as const;

export type Tier2Step = (typeof TIER2_STEPS)[number];

/** Labels in the customer's words, not the provider's. */
export const TIER2_STEP_LABELS: Record<Tier2Step, string> = {
  identity: 'Your ID',
  selfie: 'Your photo',
  residence: 'Where you live',
};

/**
 * Which step captures which image. Every image must belong to exactly one step, or no screen
 * collects it and 9PSB rejects the bundle; a test asserts this.
 */
export const TIER2_STEP_IMAGES: Record<Tier2Step, readonly Tier2ImageField[]> = {
  identity: ['idCardFront', 'idCardBack'],
  selfie: ['userPhoto', 'customerSignature'],
  residence: ['utilityBill'],
};

/** Politically-exposed-person options. 9PSB takes the string 'true' / 'false'. */
export const PEP_OPTIONS = [
  { value: 'false', label: 'No — I am not a politically exposed person' },
  { value: 'true', label: 'Yes — I hold or held a public office' },
] as const;

/** Whether this ID type needs an expiry date. NIN (code 1) does not expire. */
export function requiresExpiry(idType: string): boolean {
  return String(idType) !== '1';
}

/**
 * True when the customer has to type their NIN as a separate field. A type-1 submission already
 * carries the NIN as its `idNumber`.
 */
export function requiresSeparateNin(idType: string): boolean {
  return String(idType) !== '1';
}

/**
 * The NIN to send to the provider, whichever document was chosen. Shared so the clients and the
 * server agree on which field holds it.
 */
export function ninForUpgrade(draft: Pick<Tier2Draft, 'idType' | 'idNumber' | 'nin'>): string {
  return (String(draft.idType) === '1' ? draft.idNumber : draft.nin).trim();
}

/**
 * A Nigerian postcode as NIPOST issues them: six digits, never starting with 0.
 *
 * There is no fallback from state to postcode. The value goes to a licensed card issuer as KYC data,
 * and a state-level code is wrong for most people in that state, so it is always typed by the
 * customer (recorded via `users.postal_code_source`).
 */
export function isValidNigerianPostcode(value: string | null | undefined): boolean {
  return /^[1-9]\d{5}$/.test(String(value ?? '').trim());
}

/**
 * Per-image limit set by 9PSB: base64 images must not exceed 100,000 characters.
 *
 * 9PSB has not confirmed it is per image. If it is per request, each image gets about 16,600.
 */
export const PSB_IMAGE_MAX_BASE64_CHARS = 100_000;

/**
 * The same limit as decoded bytes (base64 carries 3 bytes per 4 characters).
 */
export const TIER2_IMAGE_MAX_BYTES = Math.floor((PSB_IMAGE_MAX_BASE64_CHARS * 3) / 4);

/** Derived from the per-image rule so it cannot drift from it. */
export const TIER2_TOTAL_MAX_BYTES = TIER2_IMAGE_FIELDS.length * TIER2_IMAGE_MAX_BYTES;

/**
 * Base64 character count, ignoring any `data:` URL prefix. This is the quantity 9PSB limits,
 * not decoded bytes.
 */
export function base64CharLength(base64: string): number {
  return String(base64 ?? '').replace(/^data:[^;]+;base64,/, '').length;
}

/** Whether one image is within 9PSB's per-image character limit. */
export function withinProviderImageLimit(base64: string): boolean {
  return base64CharLength(base64) <= PSB_IMAGE_MAX_BASE64_CHARS;
}

/** One re-encode attempt: bound the longest edge, then encode JPEG at this quality. */
export interface Tier2CompressionStep {
  maxEdge: number;
  quality: number;
}

/**
 * Ordered attempts for bringing a photo under 9PSB's character limit.
 *
 * JPEG quality does not bound output size, so the client encodes, measures and steps down until the
 * image fits. Each rung drops both resolution and quality. An ID card at 440px is still legible; if
 * even that overflows, the client reports it rather than sending a doomed request.
 */
export const TIER2_COMPRESSION_LADDER: readonly Tier2CompressionStep[] = [
  { maxEdge: 1400, quality: 0.7 },
  { maxEdge: 1100, quality: 0.62 },
  { maxEdge: 900, quality: 0.55 },
  { maxEdge: 720, quality: 0.5 },
  { maxEdge: 560, quality: 0.45 },
  { maxEdge: 440, quality: 0.4 },
];

/**
 * Fit `width`x`height` inside `maxEdge` on its longest side, preserving aspect ratio. Never scales
 * up and never returns 0, which throws in both canvas and ImageManipulator.
 */
export function scaledDimensions(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (!Number.isFinite(longest) || longest <= 0) return { width: 1, height: 1 };
  const scale = Math.min(1, maxEdge / longest);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Base64 grows by 4/3 (plus padding). Used to predict the encoded body size. */
export function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** Byte length of a base64 payload, ignoring any `data:` prefix. */
export function decodedByteLength(base64: string): number {
  const s = String(base64 ?? '').replace(/^data:[^;]+;base64,/, '');
  if (!s) return 0;
  const padding = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - padding;
}

export function totalImageBytes(images: Tier2Draft['images']): number {
  return TIER2_IMAGE_FIELDS.reduce((sum, key) => sum + (images[key]?.bytes ?? 0), 0);
}

/**
 * Which images are still missing, in presentation order. `fields` narrows the check to one step's
 * images; the default covers the whole bundle.
 */
export function missingImages(
  images: Tier2Draft['images'],
  fields: readonly Tier2ImageField[] = TIER2_IMAGE_FIELDS,
): Tier2ImageField[] {
  return fields.filter((key) => !images[key]?.base64);
}

export type Tier2Errors = Partial<Record<keyof Omit<Tier2Draft, 'images'> | 'images', string>>;

/** `YYYY-MM-DD` and a real calendar date. */
export function isIsoDate(value: string): boolean {
  const v = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  // Round-trip guards against 2026-02-31 being silently rolled forward.
  return d.toISOString().slice(0, 10) === v;
}

/**
 * Validate one wizard step, so the Continue button reflects only the fields on screen.
 * `now` is injected so the date rules are testable.
 */
export function validateTier2Step(
  step: Tier2Step,
  draft: Tier2Draft,
  now: Date = new Date(),
): { valid: boolean; errors: Tier2Errors } {
  const errors: Tier2Errors = {};
  const today = now.toISOString().slice(0, 10);

  if (step === 'identity') {
    const number = draft.idNumber.trim();
    if (!draft.idType) errors.idType = 'Choose the document you are using';
    if (!number) {
      errors.idNumber = 'Enter your ID number';
    } else if (draft.idType === '1' && !/^\d{11}$/.test(number)) {
      // NIMC publishes this format, so it can be checked with confidence.
      errors.idNumber = 'Your NIN must be exactly 11 digits';
    } else if (draft.idType !== '1' && !/^[A-Za-z0-9][A-Za-z0-9 -]{2,19}$/.test(number)) {
      errors.idNumber = 'Enter the number exactly as printed on the document';
    }

    // 9PSB rejects a missing NIN only at submission, so check it on the step where the document is chosen.
    if (requiresSeparateNin(draft.idType)) {
      const nin = draft.nin.trim();
      if (!nin) {
        errors.nin = 'Enter your NIN as well — it is required for every Tier 2 upgrade';
      } else if (!/^\d{11}$/.test(nin)) {
        errors.nin = 'Your NIN must be exactly 11 digits';
      }
    }

    /*
     * Do not name a format here. The draft stores ISO, but the clients ask for YYYY/MM/DD via
     * `@workspace/date-input`, whose fields show the exact parse error. This is the empty-field fallback.
     */
    if (!isIsoDate(draft.idIssueDate)) {
      errors.idIssueDate = 'Enter the issue date on your document';
    } else if (draft.idIssueDate > today) {
      errors.idIssueDate = 'The issue date cannot be in the future';
    }

    if (requiresExpiry(draft.idType)) {
      if (!isIsoDate(draft.idExpiryDate)) {
        errors.idExpiryDate = 'Enter the expiry date on your document';
      } else if (draft.idExpiryDate <= today) {
        errors.idExpiryDate = 'This document has expired — use a valid one';
      }
    }
  }

  if (step === 'residence') {
    if (!draft.houseNumber.trim()) errors.houseNumber = 'Enter your house number';
    if (draft.streetName.trim().length < 3) errors.streetName = 'Enter your street name';
    if (!draft.nearestLandmark.trim()) errors.nearestLandmark = 'Enter a nearby landmark';
    if (!draft.city.trim()) errors.city = 'Enter your city or town';
    if (!draft.state) errors.state = 'Select your state';
    if (!draft.localGovernment) errors.localGovernment = 'Select your local government area';

    // Required for the card issuer, not 9PSB. The message says why, since Nigerian banks rarely ask.
    if (!draft.postalCode.trim()) {
      errors.postalCode = 'Enter your postcode — your card provider requires it';
    } else if (!isValidNigerianPostcode(draft.postalCode)) {
      errors.postalCode = 'A Nigerian postcode is 6 digits, like 100001';
    }

    if (draft.pep !== 'true' && draft.pep !== 'false') {
      errors.pep = 'Answer the politically exposed person question';
    }
  }

  /*
   * Presence is checked only for this step's images. The total-size budget covers the whole request,
   * but `totalImageBytes` counts only captured images, so it fires on the capture that crosses it.
   */
  const stepImages = TIER2_STEP_IMAGES[step];
  if (stepImages?.length) {
    const missing = missingImages(draft.images, stepImages);
    if (missing.length) {
      errors.images = `Add ${missing.map((m) => TIER2_IMAGE_SPEC[m].label).join(', ')}`;
    } else if (totalImageBytes(draft.images) > TIER2_TOTAL_MAX_BYTES) {
      errors.images = 'Your photos are too large in total. Retake them at a lower quality.';
    }
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

/**
 * Validate the entire bundle, whatever step the customer is on. Submit is gated here. Iterates
 * `TIER2_STEPS` so a new step cannot be left out.
 */
export function validateTier2All(
  draft: Tier2Draft,
  now: Date = new Date(),
): { valid: boolean; errors: Tier2Errors } {
  const errors: Tier2Errors = {};
  for (const s of TIER2_STEPS) {
    Object.assign(errors, validateTier2Step(s, draft, now).errors);
  }
  return { valid: Object.keys(errors).length === 0, errors };
}

/** True when every step passes; drives the submit button. */
export function isTier2Complete(draft: Tier2Draft, now: Date = new Date()): boolean {
  return validateTier2All(draft, now).valid;
}

export interface Tier2Documents {
  idType: string;
  idNumber: string;
  idIssueDate: string;
  idExpiryDate?: string;
  userPhoto: string;
  idCardFront: string;
  idCardBack: string;
  customerSignature: string;
  utilityBill: string;
  houseNumber: string;
  streetName: string;
  state: string;
  city: string;
  localGovernment: string;
  pep: string;
  nearestLandmark: string;
  placeOfBirth?: string;
}

/**
 * Build the `documents` object the api-server forwards to 9PSB.
 *
 * Field names match `WalletTierUpgradeDocuments`. The route overrides `idType`/`idNumber` with its
 * own validated values. Empty `idExpiryDate` and `placeOfBirth` are omitted, not sent blank.
 * `postalCode` is excluded because 9PSB has no such field; `tier2PostcodeAndAddress.test.ts` asserts it.
 */
export function buildTier2Documents(draft: Tier2Draft): Tier2Documents {
  const img = (key: Tier2ImageField): string => draft.images[key]?.base64 ?? '';
  const docs: Tier2Documents = {
    idType: draft.idType,
    idNumber: draft.idNumber.trim(),
    idIssueDate: draft.idIssueDate.trim(),
    userPhoto: img('userPhoto'),
    idCardFront: img('idCardFront'),
    idCardBack: img('idCardBack'),
    customerSignature: img('customerSignature'),
    utilityBill: img('utilityBill'),
    houseNumber: draft.houseNumber.trim(),
    streetName: draft.streetName.trim(),
    state: draft.state,
    city: draft.city.trim(),
    localGovernment: draft.localGovernment,
    pep: draft.pep,
    nearestLandmark: draft.nearestLandmark.trim(),
  };
  if (requiresExpiry(draft.idType) && draft.idExpiryDate.trim()) {
    docs.idExpiryDate = draft.idExpiryDate.trim();
  }
  if (draft.placeOfBirth.trim()) {
    docs.placeOfBirth = draft.placeOfBirth.trim();
  }
  return docs;
}

/** Step navigation helpers, so the wizard cannot walk off either end. */
export function nextStep(step: Tier2Step): Tier2Step {
  const i = TIER2_STEPS.indexOf(step);
  return TIER2_STEPS[Math.min(i + 1, TIER2_STEPS.length - 1)];
}

export function previousStep(step: Tier2Step): Tier2Step {
  const i = TIER2_STEPS.indexOf(step);
  return TIER2_STEPS[Math.max(i - 1, 0)];
}

export function stepNumber(step: Tier2Step): number {
  return TIER2_STEPS.indexOf(step) + 1;
}


// Tier 2 milestone state, shared by both clients.

/** How the Tier 2 step is presented on the KYC checklist. */
export type Tier2MilestoneState = "verified" | "pending" | "rejected" | "action" | "locked";

export interface Tier2StatusLike {
  kycTier?: number | null;
  bvnVerified?: boolean | null;
  ninVerified?: boolean | null;
  /** From GET /api/kyc/status: PENDING | VERIFIED | FAILED | SIMULATED. */
  identityStatus?: string | null;
}

/**
 * The Tier 2 milestone's state, including the in-review and declined cases.
 *
 * 9PSB reviews upgrades asynchronously. PENDING maps to a non-interactive state so the customer
 * cannot submit a duplicate request. `identityStatus` is read only after Tier 1, because before
 * that it can describe the BVN check instead.
 */
export function tier2MilestoneState(status: Tier2StatusLike | null | undefined): Tier2MilestoneState {
  const tier = Number(status?.kycTier ?? 0);
  const bvnVerified = status?.bvnVerified === true || tier >= 1;
  const identityVerified = status?.ninVerified === true || tier >= 2;

  if (identityVerified) return "verified";
  if (!bvnVerified) return "locked";

  const identityStatus = String(status?.identityStatus ?? "").toUpperCase();
  if (identityStatus === "PENDING") return "pending";
  if (identityStatus === "FAILED") return "rejected";

  return "action";
}
