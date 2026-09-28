/**
 * Tier 2 wallet upgrade — the 9PSB WaaS v3.1 §6a document bundle.
 *
 * ## Why this file is the size it is
 *
 * `POST /api/kyc/nin` does not verify a NIN in isolation. There is no standalone
 * NIN endpoint at the provider (see the note in the api-server's kyc route and
 * `PsbAdapter.verifyNin` → UNSUPPORTED). Tier 2 rides on 9PSB's
 * `POST /api/v1/wallet_upgrade`, and that call refuses to proceed without a
 * complete document bundle. `PsbAdapter.upgradeWalletTier` enumerates the
 * mandatory fields and fails the request locally — before it ever reaches the
 * provider — with "Missing required document fields for a tier 2 upgrade: …".
 *
 * That is exactly why Tier 2 was failing: the client sent `{ nin }` and nothing
 * else, so the adapter's `missing` list was never empty. Collecting the full
 * bundle is not gold-plating; it is the minimum the provider accepts.
 *
 * ## The contract, verbatim from the adapter
 *
 * Mandatory for tier 2:
 *   userPhoto, idNumber, idIssueDate, idCardFront, idCardBack, houseNumber,
 *   streetName, state, city, localGovernment, pep, customerSignature,
 *   utilityBill, nearestLandmark
 * Plus `idExpiryDate` for every ID type EXCEPT NIN (§6a: "Mandatory, Optional for
 * NIN" — a NIN does not expire).
 * Optional: placeOfBirth.
 * Tier 3 additionally requires proofOfAddressVerification (handled by the Tier 3
 * screen, not here).
 *
 * `userPhoto`, `idCardFront`, `idCardBack`, `customerSignature` and `utilityBill`
 * are **base64** strings (`WalletUpgradeParams` in psb-waas.ts marks each one
 * `// base64`). Everything else is plain text.
 *
 * ## Why three steps now, and why there were five
 *
 * The wizard was `document → photos → address → declaration → review`. That split
 * was drawn along the shape of the 9PSB payload — a screen per section of §6a —
 * rather than along anything a customer recognises. Two of the five barely earned a
 * screen: `declaration` was a single yes/no radio group, and `review` collected
 * nothing at all. A customer who came to "verify my NIN" was counted through five
 * screens and reported it as such: *"NIN verification should be one step not 4 … I
 * thought it NIN other ID and Utility?"*
 *
 * The steps are now grouped the way that sentence groups them — by the thing the
 * customer is holding:
 *
 *   identity  ("Your ID")        idType, idNumber, idIssueDate, idExpiryDate,
 *                               idCardFront, idCardBack
 *   selfie    ("Your photo")     userPhoto, customerSignature
 *   residence ("Where you live") houseNumber, streetName, city, state,
 *                               localGovernment, nearestLandmark, utilityBill, pep
 *
 * **No field was dropped.** This is a regrouping of the same fourteen mandatory
 * fields and five images onto fewer screens. It could not be a reduction: the
 * adapter's `required` list above is checked before the request leaves our server,
 * and 9PSB rejects an incomplete bundle, so removing any one of these makes Tier 2
 * impossible rather than shorter. Every validation rule that ran under the old five
 * step names still runs — under the step that now owns the field.
 *
 * `review` is gone as a *step*, not as a *safeguard*. The customer still sees what is
 * about to be sent, as a compact summary rendered directly above the submit button on
 * `residence`. A whole screen that collects nothing is what made this feel like five
 * steps; the summary was never the problem, its own page number was.
 *
 * The PEP declaration lives on `residence` because it is one radio group, and because
 * it is asked for the same reason the address is: it is a residency-and-standing
 * question, not an identity one.
 *
 * This module is deliberately free of React and react-native so every rule below
 * is unit-testable without a device.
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
 * The whole wizard's state, in one object.
 *
 * Grouped by the step that collects each field, so the draft reads in the same
 * order the customer fills it in. `images` stays one map rather than being split
 * per step — `TIER2_STEP_IMAGES` below says which step owns which image, and the
 * payload builder wants them together anyway.
 */
export interface Tier2Draft {
  // ── identity ──────────────────────────────────────────────────────────────
  idType: string;
  idNumber: string;
  /**
   * The customer's NIN, required by 9PSB on EVERY Tier 2 upgrade whichever document is
   * photographed.
   *
   * ## Why this is separate from `idNumber`
   *
   * `idType` + `idNumber` describe the document being uploaded. The NIN is a different thing, and
   * 9PSB want both. Measured against their sandbox on 2026-09-13:
   *
   *     idType 2 (Driver's Licence), nin ""   -> FAILED responseCode 96 "nin is required"
   *     idType 2 (Driver's Licence), nin set  -> SUCCESS "Wallet Upgrade request Submitted!"
   *
   * Before this field existed, choosing a driver's licence, voter's card or passport produced a
   * provider rejection every time, because the client sent no NIN and the server sent `nin: ""`. The
   * picker was offering three options that could not work.
   *
   * When `idType` is '1' this stays empty and the NIN is read from `idNumber` — asking for the same
   * eleven digits twice on one screen would be its own defect. `ninForUpgrade` resolves which.
   */
  nin: string;
  idIssueDate: string;
  idExpiryDate: string;
  // ── residence ─────────────────────────────────────────────────────────────
  houseNumber: string;
  streetName: string;
  nearestLandmark: string;
  city: string;
  state: string;
  localGovernment: string;
  /**
   * Postcode — asked here, and NOT sent to 9PSB.
   *
   * ## Why it lives on the Tier 2 address step
   *
   * The USD/naira card issuer refuses a KYC submission without one, and 9PSB requires
   * one nowhere. So before this field existed, a customer finished Tier 2, was told they
   * were verified, and then hit "we need a little more detail" on the Create Card screen
   * — sent to a different screen to type an address they had *just* typed here. The
   * postcode was the only genuinely new thing that screen collected.
   *
   * ## Why it is not in `Tier2Documents`
   *
   * `buildTier2Documents` is the 9PSB `wallet_upgrade` payload and it is deliberately
   * unchanged by this field. 9PSB has no postcode field in §6a; adding an unexpected key
   * to a provider payload to serve a *different* provider's requirement risks a
   * validation rejection on the upgrade itself, which would break Tier 2 for everyone to
   * benefit cards. The postcode travels as a top-level field on our own request instead
   * and is persisted locally. A test asserts the 9PSB payload still contains no postcode.
   */
  postalCode: string;
  /** Optional at the provider (§6a), so it gates nothing. */
  placeOfBirth: string;
  /** 'true' | 'false' — a politically exposed person declaration. */
  pep: string;
  // ── images, spread across all three steps ─────────────────────────────────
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
 * The wizard steps, in order.
 *
 * Three, grouped by what the customer is holding rather than by which section of
 * the 9PSB payload the field lands in — see the regrouping note at the top of this
 * file. `nextStep`, `previousStep`, `stepNumber` and both step rails are all derived
 * from this array, so changing it changes the wizard everywhere at once.
 */
export const TIER2_STEPS = ['identity', 'selfie', 'residence'] as const;

export type Tier2Step = (typeof TIER2_STEPS)[number];

/**
 * Labels in the customer's words, not the provider's. "Your ID" rather than
 * "Document", because the complaint that prompted this restructure was phrased as
 * "NIN, other ID and Utility" — that is the vocabulary being answered.
 */
export const TIER2_STEP_LABELS: Record<Tier2Step, string> = {
  identity: 'Your ID',
  selfie: 'Your photo',
  residence: 'Where you live',
};

/**
 * Which step captures which image.
 *
 * The five images used to sit together on one `photos` screen, which is why that
 * screen existed at all. They now travel with the thing they are a photo *of*: the
 * ID card scans belong beside the ID number, the utility bill belongs beside the
 * address it proves. Only `customerSignature` has no natural partner, so it joins
 * the selfie — both are "a picture of you", and neither needs a screen alone.
 *
 * Exhaustiveness matters: an image missing from every step here would be collected
 * by no screen and then rejected by 9PSB. A test asserts the union of these lists
 * is exactly `TIER2_IMAGE_FIELDS`, with no field appearing twice.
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
 * True when the customer has to type their NIN as a separate field.
 *
 * Only for the non-NIN documents. A type-1 submission already carries the NIN as its `idNumber`, so
 * a second field would ask for the same eleven digits twice.
 */
export function requiresSeparateNin(idType: string): boolean {
  return String(idType) !== '1';
}

/**
 * The NIN to send to the provider, whichever document was chosen.
 *
 * One function so the two clients and the server cannot disagree about which field holds the NIN —
 * the exact disagreement that made three of the four ID types unusable.
 */
export function ninForUpgrade(draft: Pick<Tier2Draft, 'idType' | 'idNumber' | 'nin'>): string {
  return (String(draft.idType) === '1' ? draft.idNumber : draft.nin).trim();
}

/**
 * A Nigerian postcode, as NIPOST actually issues them.
 *
 * Six digits. The first is one of nine postal zones, the next two the dispatch district,
 * the last three the delivery area — so the leading digit is never 0, and the real range
 * starts at 100001 (Ikeja HO, Lagos). `[1-9]\d{5}` is therefore the honest rule: it
 * rejects `000000`, `012345` and short input without pretending to know which of the
 * ~900,000 remaining combinations are assigned.
 *
 * ## Why there is no state-to-postcode fallback table here
 *
 * The obvious shortcut is to derive a code from the customer's state — Lagos → 100001,
 * FCT → 900001. Those two values are real (they are the head-office codes for Ikeja and
 * Garki), so the temptation is understandable, and it was explicitly considered and
 * rejected.
 *
 * Three reasons:
 *
 *  1. **It is our assertion, not the customer's.** This value is forwarded to a licensed
 *     card issuer as part of a KYC submission. Deriving it silently means PulsePay states
 *     a fact about where somebody lives that nobody checked and the customer never saw.
 *     Everything else in `buildVerifiedProfile` refuses to do exactly this — an
 *     unverified date of birth is sent as absent rather than guessed.
 *  2. **A state-level code is wrong for most people in that state.** NIPOST codes are per
 *     delivery area; a state has hundreds. Lagos State is not 100001 — Ikeja's head
 *     office is. Stamping it on a customer in Badagry records a real code for the wrong
 *     place, which is worse than a blank, because a blank is visibly missing and a wrong
 *     code looks verified.
 *  3. **Prefilling a guess is the same problem with an extra tap.** A prefilled field is
 *     accepted, not read. "Confirm this suggestion" reliably produces confirmations of
 *     whatever was suggested, so it launders our guess into the customer's assertion
 *     without adding any accuracy.
 *
 * So the postcode is asked for, once, on the step that already asks where the customer
 * lives — and for customers who verified before this field existed, asked once more in a
 * single-field prompt at the moment it is actually needed. Nothing is derived. What the
 * customer typed is recorded as having been typed, via `users.postal_code_source`.
 */
export function isValidNigerianPostcode(value: string | null | undefined): boolean {
  return /^[1-9]\d{5}$/.test(String(value ?? '').trim());
}

/**
 * Payload budget — set by 9PSB, not by us.
 *
 * ## The provider's constraint
 *
 * 9PSB, in writing: *"if you are using Base64 to pass the image, the character
 * length should not exceed 100,000 characters."* That is a limit on the **base64
 * character count of each image**, which is the unit it is expressed in here.
 * Deriving everything else from it means the provider's number appears once.
 *
 * ## What this replaced, and why it mattered
 *
 * This was previously a locally-invented ceiling of 1,600,000 decoded bytes per
 * image, reasoned from our own 12 MB JSON body limit. That is about 2,133,336
 * base64 characters — **21x over what 9PSB accepts**. Every image that passed our
 * validation was far too large for the provider, in both clients.
 *
 * It was not caught by the successful sandbox round-trip because that used a
 * 772-byte JPEG fixture, roughly 1,030 base64 characters. A test asset three
 * orders of magnitude smaller than a real photo proved the field plumbing and
 * nothing about the size limit.
 *
 * ## Ambiguity worth closing
 *
 * "The image" reads as per-image, which is how it is implemented. If 9PSB meant
 * 100,000 characters for the whole request, the real per-image budget across six
 * images would be ~16,600 characters and these numbers all need revisiting.
 *
 * STILL UNCONFIRMED by 9PSB. Treat the per-image reading as an assumption, not as
 * something they have agreed to.
 */
export const PSB_IMAGE_MAX_BASE64_CHARS = 100_000;

/**
 * The same limit as decoded bytes, for the byte-oriented UI budget.
 * base64 carries 3 bytes per 4 characters, so this is the largest image that can
 * possibly encode within the character limit.
 */
export const TIER2_IMAGE_MAX_BYTES = Math.floor((PSB_IMAGE_MAX_BASE64_CHARS * 3) / 4);

/**
 * Derived rather than chosen, so it cannot drift from the per-image rule: if every
 * image is within the provider's limit, the total is within this by construction.
 */
export const TIER2_TOTAL_MAX_BYTES = TIER2_IMAGE_FIELDS.length * TIER2_IMAGE_MAX_BYTES;

/**
 * Base64 character count, ignoring any `data:` URL prefix.
 *
 * This is the quantity 9PSB actually limits. Checking decoded bytes instead is off
 * by the 4/3 factor, which is exactly the kind of near-miss that passes locally and
 * is rejected by the provider.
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
 * ## Why a ladder and not one quality setting
 *
 * A JPEG quality value does not bound the output size — it bounds how much detail is
 * discarded, and the resulting byte count depends entirely on the image. A blank wall
 * at q0.7 is a few kilobytes; a detailed utility bill at the same setting can be
 * hundreds. Both clients previously used a single fixed setting (web: 1600px @ 0.72,
 * mobile: no resize at all, quality 0.5) and therefore could not guarantee anything.
 * The only reliable approach is to encode, measure the actual character count, and
 * step down until it fits.
 *
 * The first rung is where most documents already land, so the common case is one
 * encode. Each subsequent rung drops both resolution and quality, because reducing
 * one alone hits a floor: past a point, extra quality on a large image costs more
 * than the same quality on a smaller one.
 *
 * The last rung is deliberately small. An ID card at 440px is still legible for
 * verification, and a rejected upgrade is worse for the customer than a soft image.
 * If even that overflows, the client says so rather than sending a doomed request.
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
 * Fit `width`x`height` inside `maxEdge` on its longest side, preserving aspect ratio.
 * Never scales up, and never returns a zero dimension — a 1px result is still a valid
 * image, whereas 0 throws in both canvas and ImageManipulator.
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
 * Which images are still missing, in presentation order.
 *
 * `fields` narrows the question to one step's images, which is what per-step
 * validation needs now that the five are spread across three screens: a Continue
 * button must not complain about a photo the customer has not been asked for yet.
 * Defaults to the whole bundle, which is the question the submit button asks.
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
 * Validate one wizard step. Split per step so the Continue button reflects only
 * the fields the customer can currently see — a form that disables its own button
 * because of a field on another screen is unusable.
 *
 * Every rule here also ran under the old five-step split; they have moved step, not
 * changed. The mapping is: `document` → `identity`, `declaration` → `residence`,
 * `address` → `residence`, and the `photos` image checks split three ways along
 * `TIER2_STEP_IMAGES`. `review`'s aggregate check is now `isTier2Complete`, which is
 * what gates submit.
 *
 * `now` is injected so the "issue date in the past / expiry in the future" rules
 * are testable.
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

    /*
     * The NIN, for every document except the NIN itself.
     *
     * Checked on this step rather than at submission because the provider's refusal — `96 nin is
     * required` — arrives after the customer has photographed four documents and taken a selfie.
     * Asking for eleven digits on the screen where they chose the document costs them nothing; being
     * rejected three screens later costs them the whole submission.
     */
    if (requiresSeparateNin(draft.idType)) {
      const nin = draft.nin.trim();
      if (!nin) {
        errors.nin = 'Enter your NIN as well — it is required for every Tier 2 upgrade';
      } else if (!/^\d{11}$/.test(nin)) {
        errors.nin = 'Your NIN must be exactly 11 digits';
      }
    }

    /*
     * These messages must NOT name a format. The draft stores ISO, but that is an
     * internal wire detail — both clients now ask the customer for YYYY/MM/DD via
     * `@workspace/date-input`, so telling them to "enter it as YYYY-MM-DD" would
     * describe a field that does not exist. The date fields render the precise
     * reason from `parseDateInput` anyway; this is the fallback for an empty field.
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

    /*
     * Required — and it is the one field here that 9PSB does not want.
     *
     * Asked now because this is the screen that asks where the customer lives, and
     * because the alternative is what used to happen: the customer reaches Create Card,
     * is told their profile is incomplete, and is sent to re-enter an address they
     * already gave. The error text says what it is for, since a customer who has never
     * been asked their postcode by a Nigerian bank deserves to know why this one is.
     */
    if (!draft.postalCode.trim()) {
      errors.postalCode = 'Enter your postcode — your card provider requires it';
    } else if (!isValidNigerianPostcode(draft.postalCode)) {
      errors.postalCode = 'A Nigerian postcode is 6 digits, like 100001';
    }

    // Was its own `declaration` screen. One radio group does not earn a step, and
    // it is asked for the same reason the address is.
    if (draft.pep !== 'true' && draft.pep !== 'false') {
      errors.pep = 'Answer the politically exposed person question';
    }
  }

  /*
   * The image rules, formerly the whole of the `photos` step.
   *
   * Presence is checked only for the images THIS step asks for, so Continue reflects
   * the screen the customer is looking at.
   *
   * The total-bytes budget is a property of the whole request, not of one screen, so
   * it is checked on every step that can add an image. `totalImageBytes` only counts
   * what has actually been captured, so this can never fire over a photo the customer
   * has not been asked for yet — it fires the moment their latest capture pushes the
   * bundle over, which is the moment they can still do something about it.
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
 * Validate the entire bundle, whatever step the customer is on.
 *
 * This is what the old `review` step's aggregate check was for, and it is the reason
 * dropping that screen is safe: the gate was never the page, it was this. Submit is
 * driven from here, so a gap left on `identity` still blocks a submission attempted
 * from `residence`.
 *
 * Iterates `TIER2_STEPS` rather than naming steps, so a future step cannot be added
 * to the wizard and silently left out of the completeness check.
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

/** True when every step passes — drives the submit button. */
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
 * Field names match `WalletTierUpgradeDocuments` exactly — the route merges its
 * own validated `idType`/`idNumber` over the top, so those two are sent for
 * completeness rather than authority. `idExpiryDate` and `placeOfBirth` are
 * omitted entirely when empty rather than sent blank, because the adapter treats
 * any falsy mandatory field as missing and a blank optional one is noise.
 *
 * ## `draft.postalCode` is deliberately NOT in here
 *
 * The residence step now collects a postcode, and this payload does not carry it. That
 * is the point, not an oversight.
 *
 * 9PSB's §6a document list has no postcode field. The postcode exists solely because the
 * card issuer's KYC refuses a submission without one. Adding an unrecognised key to a
 * provider payload in order to satisfy a *different* provider is how a working
 * integration breaks: a strict validator rejects the whole upgrade, and Tier 2 — which
 * gates the naira wallet, not just cards — fails for every customer.
 *
 * So this function's output is byte-for-byte what 9PSB received before the postcode
 * existed. The postcode rides as a top-level field on our own request and is persisted
 * locally for the card issuer to read. `tier2PostcodeAndAddress.test.ts` asserts both
 * halves: that the key is absent here, and that the field list is otherwise unchanged.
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


// ─────────────────────────────────────────────────────────────────────────────
// Tier 2 milestone state — shared by both clients
// ─────────────────────────────────────────────────────────────────────────────

/** How the Tier 2 step is presented on the KYC checklist. */
export type Tier2MilestoneState = "verified" | "pending" | "rejected" | "action" | "locked";

export interface Tier2StatusLike {
  kycTier?: number | null;
  bvnVerified?: boolean | null;
  ninVerified?: boolean | null;
  /** From GET /api/kyc/status — PENDING | VERIFIED | FAILED | SIMULATED. */
  identityStatus?: string | null;
}

/**
 * The Tier 2 milestone's state, including the in-review and declined cases.
 *
 * ## Why this is shared, and why it exists at all
 *
 * Both clients derived this as `ninVerified ? "verified" : bvnVerified ? "action"
 * : "locked"` and ignored `identityStatus` completely — even though
 * `GET /api/kyc/status` returns it. 9PSB reviews a Tier 2 upgrade asynchronously, so
 * a customer sits in PENDING for real time, and during that window both apps showed
 * the step as an untouched, tappable "Add a valid ID". That invites a second
 * submission of a bundle already under review. A DECLINED upgrade looked exactly the
 * same, so the one customer who most needs to know something went wrong was told
 * nothing.
 *
 * `identityStatus` is only read once Tier 1 is done. Before that it can describe the
 * BVN identity check rather than the Tier 2 upgrade, and reading it earlier would
 * mislabel the step.
 *
 * PENDING deliberately maps to a NON-interactive state in both UIs: the correct
 * action while a review is open is to wait, and offering a button would produce a
 * duplicate upgrade request.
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
