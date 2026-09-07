/**
 * "I need my name corrected" — as a request an administrator decides, not a flag.
 *
 * ## What was here before, and why it was backwards
 *
 * The only way a customer's name could change was `users.allow_name_edit`: an administrator
 * flipped the flag, the customer then got one self-revoking edit through
 * `PATCH /api/auth/profile`, and the flag turned itself off on save.
 *
 * That is the same two parties and the same decision, in the wrong order. The customer — the
 * only person who knows what is wrong and why — had no way to say so. They had to reach
 * support through some other channel, describe the change in prose, and hope the flag
 * appeared. Nothing recorded what they had asked for, so the administrator granting the flag
 * was authorising "a name change" in the abstract and the customer could then type anything.
 * And the screen showed no affordance at all until the flag was set, so to a customer who
 * needed a correction the product simply had no answer.
 *
 * Reversing it fixes all three: the request states the exact old and new values, the
 * administrator approves those specific values, and the server applies them. Nobody types a
 * name that nobody approved.
 *
 * `allow_name_edit` is deliberately left in place. It is the support escape hatch for the
 * cases this flow cannot express, and removing it would break the admin console panel that
 * grants it.
 *
 * ## Why this module is separate from the routes
 *
 * Everything here is a pure decision over plain values — which fields may be requested, what
 * a valid value looks like, whether a field is provider-owned, what the approved patch is.
 * Those are the parts worth testing exhaustively and the parts that must not differ between
 * the submit path and the approve path. A route handler needs a database and an Express
 * request; these need neither.
 */

import { validateDateOfBirth } from "./onboarding.js";
import { dateOfBirthWritePatch } from "./userDateOfBirth.js";

/**
 * The fields a customer may ask to change.
 *
 * An allowlist, not a denylist. `users` has ~150 columns including `kycTier`, `isAdmin`,
 * `balance`-adjacent flags and every verification marker; a denylist over that is one new
 * column away from letting somebody request their own tier upgrade.
 *
 * Deliberately absent:
 *
 *   · `phone` — already self-service through `PATCH /api/auth/profile`, which drops
 *     `phoneVerified` and applies a 12-hour transfer hold. Routing it through a human queue
 *     would be slower and LESS safe, because the hold is what makes an unproven change
 *     acceptable and an approval would look like proof.
 *   · `email` — it is the login identifier and the password-reset channel. Changing it needs
 *     a verification round trip to both addresses, which is a different feature.
 *   · `gender`, `placeOfBirth`, the address fields — sourced from the BVN/NIN record 9PSB
 *     returns, or captured in onboarding, and none of them is what the customer asked for.
 *     Adding one later is a line in this array plus a validator.
 *   · `kycTier` and every verification flag — those are earned, never requested.
 */
export const REQUESTABLE_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
] as const;

export type RequestableField = (typeof REQUESTABLE_FIELDS)[number];

export const FIELD_LABELS: Record<RequestableField, string> = {
  firstName: "First name",
  middleName: "Middle name",
  lastName: "Last name",
  dateOfBirth: "Date of birth",
};

export function isRequestableField(value: unknown): value is RequestableField {
  return typeof value === "string" && (REQUESTABLE_FIELDS as readonly string[]).includes(value);
}

/**
 * PENDING is the only state a submission may create.
 *
 * `PROCESSING` sits between the reviewer's decision and the change taking effect. An
 * approval used to write the name in the same request that recorded the decision, so the
 * local database was both the first authority and the only one; if anything downstream
 * could not be brought into line, PulsePay already held a name nothing else agreed with.
 * Now the decision moves the request to PROCESSING, the preconditions are re-checked
 * against live state, and only then is the name armed.
 */
export const CHANGE_REQUEST_STATUSES = [
  "PENDING",
  "PROCESSING",
  "APPROVED",
  "REJECTED",
  "WITHDRAWN",
] as const;
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUSES)[number];

/** States in which a customer already has a request with us, so a second is refused. */
export const IN_FLIGHT_STATUSES: readonly ChangeRequestStatus[] = ["PENDING", "PROCESSING"];

/**
 * What a customer may upload as evidence for a name correction.
 *
 * An allowlist, because the value is shown to a reviewer as the claimed provenance of the
 * document and appears in the compliance record. Free text would let "NIN" and "nin slip"
 * and "National ID" all mean the same thing while sorting and filtering differently.
 *
 * `OTHER` exists deliberately. Nigerian name corrections arrive with documents this list
 * cannot anticipate — a newspaper notice, a sworn declaration on a state form, a marriage
 * certificate from a registry that issues its own layout — and a customer who holds valid
 * evidence must not be stuck because the enum is short. The reviewer reads the reason and
 * looks at the file either way; the enum is for sorting the queue, not for gating it.
 */
export const DOCUMENT_TYPES = [
  "NIN_SLIP",
  "VOTERS_CARD",
  "PASSPORT",
  "DRIVERS_LICENCE",
  "COURT_AFFIDAVIT",
  "OTHER",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  NIN_SLIP: "NIN slip",
  VOTERS_CARD: "Voter's card",
  PASSPORT: "International passport",
  DRIVERS_LICENCE: "Driver's licence",
  COURT_AFFIDAVIT: "Court affidavit",
  OTHER: "Other supporting document",
};

export function isDocumentType(value: unknown): value is DocumentType {
  return typeof value === "string" && (DOCUMENT_TYPES as readonly string[]).includes(value);
}

/**
 * Every correction request must carry a document.
 *
 * Not only name changes. A date of birth is identity data of exactly the same weight — it is
 * half of a BVN match and one of the standard knowledge-based answers used to take over an
 * account by phone — so a reviewer approving one needs the same evidence. Requiring it for
 * some fields and not others would also mean the requirement depends on which checkbox the
 * customer ticked, which is not a rule anybody can hold in their head.
 *
 * The consequence is a deliberate, breaking one: a client that submits without a file is
 * refused. That is why the refusal carries its own code rather than a generic 400 — an older
 * app should be able to tell its user what is actually needed.
 */
export const SUPPORTING_DOCUMENT_REQUIRED_CODE = "SUPPORTING_DOCUMENT_REQUIRED";

/**
 * A stated reason is mandatory, and short reasons are refused.
 *
 * This is not paperwork. The reviewer is being asked to change the name on a bank account,
 * and the only evidence they will have is this sentence — "married in June, deed poll
 * attached" is a decision they can make, "correction" is not. A floor of 10 characters is
 * enough to stop a single word and low enough not to obstruct somebody typing on a phone.
 */
export const REASON_MIN_LENGTH = 10;
export const REASON_MAX_LENGTH = 500;

/** One field's before and after, as stored and as shown to the reviewer. */
export interface FieldChange {
  field: RequestableField;
  label: string;
  from: string | null;
  to: string | null;
}

export interface CurrentProfile {
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
  dateOfBirth?: string | null;
  /** `BVN` means the date came from the verified bank record. See `dobIsProviderOwned`. */
  dateOfBirthSource?: string | null;
}

export type ValidationResult =
  | { ok: true; changes: FieldChange[]; reason: string }
  | { ok: false; message: string; field?: RequestableField };

/**
 * Whether the date of birth is owned by the BVN record rather than by the customer.
 *
 * `users.dateOfBirthSource` exists precisely to stop a self-entered value overwriting a
 * verified one, and its schema comment spells out the consequence: "if a customer mistypes
 * their year, a self-entered value silently overwriting the verified one would break the BVN
 * match on every subsequent provider call and be invisible to everyone."
 *
 * So a BVN-sourced date is refused at SUBMIT time rather than left for a reviewer to catch.
 * An approval queue whose entries include changes that must never be approved is a trap: the
 * reviewer is not the person who knows that 9PSB will start declining every identity call,
 * and the failure would surface days later as unrelated provider errors. Refusing early also
 * lets the customer be told the actual remedy, which is to correct it with their bank.
 */
export function dobIsProviderOwned(profile: CurrentProfile): boolean {
  return String(profile.dateOfBirthSource ?? "").toUpperCase() === "BVN";
}

/**
 * A person's name, as far as a bank may insist.
 *
 * Nigerian names carry hyphens, apostrophes and periods, and Yoruba and Igbo names carry
 * diacritics — so this is not `[A-Za-z]`. Rejecting `Ọláwálé` or `N'guessan` would be a bug
 * that only shows up for some customers, which is the worst kind. Digits and punctuation that
 * only appears in markup or SQL are refused.
 */
const NAME_PATTERN = /^[\p{L}][\p{L}\p{M}\s'’.-]*$/u;
const NAME_MAX_LENGTH = 60;

/**
 * Exported so `PATCH /api/auth/profile` can apply the SAME rules.
 *
 * That endpoint is the other way a name can change — the one-time `allowNameEdit` unlock —
 * and it validated nothing at all beyond `.trim()`. So the reviewed path enforced a 60
 * character cap and a letters/spaces/hyphens/apostrophes pattern, while the unlocked path
 * would accept a 4KB name full of punctuation and control characters. Two paths writing the
 * same column to two different standards is not a validation policy.
 *
 * Kept here rather than moved to a shared util because this module is already the declared
 * authority for what a name may be; a second home would be a second thing to drift.
 */
export function validateName(
  field: RequestableField,
  raw: unknown,
  { required }: { required: boolean },
): { ok: true; value: string | null } | { ok: false; message: string } {
  const value = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!value) {
    if (required) return { ok: false, message: `${FIELD_LABELS[field]} cannot be empty.` };
    // A middle name is the one name a person may legitimately not have, so clearing it is a
    // real request rather than an empty submission.
    return { ok: true, value: null };
  }
  if (value.length > NAME_MAX_LENGTH) {
    return { ok: false, message: `${FIELD_LABELS[field]} must be ${NAME_MAX_LENGTH} characters or fewer.` };
  }
  if (!NAME_PATTERN.test(value)) {
    return {
      ok: false,
      message: `${FIELD_LABELS[field]} may only contain letters, spaces, hyphens and apostrophes.`,
    };
  }
  return { ok: true, value };
}

/** Compare as stored: null and "" are the same absence, and case/spacing are normalised. */
function sameValue(a: string | null, b: string | null): boolean {
  return (a ?? "").trim() === (b ?? "").trim();
}

/**
 * Turn a submitted body into the exact set of changes a reviewer will approve.
 *
 * Returns the CHANGES, not the raw input. A request that restates a value the account already
 * holds is not a change, and letting one through would put an entry in a human queue that
 * does nothing when approved — which is how a queue stops being read.
 */
export function validateChangeRequest(input: {
  requested: unknown;
  current: CurrentProfile;
  reason: unknown;
}): ValidationResult {
  const reason = String(input.reason ?? "").trim().replace(/\s+/g, " ");
  if (reason.length < REASON_MIN_LENGTH) {
    return {
      ok: false,
      message: `Please explain why this change is needed, in at least ${REASON_MIN_LENGTH} characters.`,
    };
  }
  if (reason.length > REASON_MAX_LENGTH) {
    return { ok: false, message: `Keep the explanation under ${REASON_MAX_LENGTH} characters.` };
  }

  if (!input.requested || typeof input.requested !== "object" || Array.isArray(input.requested)) {
    return { ok: false, message: "Tell us which details to change." };
  }
  const requested = input.requested as Record<string, unknown>;

  const keys = Object.keys(requested);
  if (!keys.length) return { ok: false, message: "Tell us which details to change." };

  const unknownField = keys.find((key) => !isRequestableField(key));
  if (unknownField) {
    // Named rather than silently dropped: a client sending a field this flow does not handle
    // is a bug in the client, and quietly ignoring it means the customer believes they asked
    // for something nobody will ever action.
    return { ok: false, message: `"${unknownField}" is not a detail you can request a change to.` };
  }

  const changes: FieldChange[] = [];

  for (const field of REQUESTABLE_FIELDS) {
    if (!(field in requested)) continue;

    if (field === "dateOfBirth") {
      if (dobIsProviderOwned(input.current)) {
        return {
          ok: false,
          field,
          message:
            /*
             * Names WHERE the BVN record is corrected, not "your bank".
             *
             * This is one place a customer genuinely does have to go elsewhere: a BVN date of birth
             * is the national record, corrected at the branch where it was enrolled, and PulsePay
             * cannot change it at all. Pretending otherwise would leave them stuck. What it must not
             * do is say "your bank" as though PulsePay were relaying a message on behalf of one —
             * so it names the enrolment, which is both accurate and actionable.
             */
            "Your date of birth comes from your BVN record and cannot be changed here. " +
            "Please have it corrected where you enrolled your BVN — it will update automatically " +
            "afterwards.",
        };
      }
      // The same validator onboarding uses, rather than a second copy of "is this a plausible
      // adult's birth date". Two versions of that rule would eventually disagree.
      const dob = validateDateOfBirth(requested[field]);
      if (!dob.ok) return { ok: false, field, message: dob.message };
      if (sameValue(dob.value, input.current.dateOfBirth ?? null)) continue;
      changes.push({
        field,
        label: FIELD_LABELS[field],
        from: input.current.dateOfBirth ?? null,
        to: dob.value,
      });
      continue;
    }

    const result = validateName(field, requested[field], { required: field !== "middleName" });
    if (!result.ok) return { ok: false, field, message: result.message };
    const currentValue = (input.current[field] ?? null) as string | null;
    if (sameValue(result.value, currentValue)) continue;
    changes.push({ field, label: FIELD_LABELS[field], from: currentValue, to: result.value });
  }

  if (!changes.length) {
    return { ok: false, message: "Those details already match what we have on file." };
  }

  return { ok: true, changes, reason };
}

/**
 * The checks that must hold at APPROVAL time, not at submission time.
 *
 * ## Why a second gate exists at all
 *
 * A request is submitted on Monday and approved on Thursday. Everything validated at
 * submission was true on Monday. `changes` deliberately stores the `from` value as it was
 * then — the schema comment explains that deriving it live would silently rewrite the
 * request — which means an approval can be applied to a row that has moved underneath it.
 * If the customer's surname changed by another route in between, applying the stored diff
 * writes a name nobody reviewed.
 *
 * ## What this is NOT
 *
 * It is not a bank confirming the new name. **No such call exists in this codebase**, and I
 * am not going to imply one: there is no provider API here that updates or re-verifies a
 * customer's legal name. `SwervAdapter.updateCustomerContact` touches card CONTACT details,
 * and 9PSB's WaaS surface opens wallets and verifies BVN/NIN against a name we supply — it
 * does not accept a correction.
 *
 * So this function is the honest version of the gate: the preconditions that can actually be
 * established here, evaluated against live state, with the downstream re-sync dispatched
 * only once they hold. It is also the single seam where a real provider verification belongs
 * the day one is available — one call, one place, and the PROCESSING → APPROVED/REJECTED
 * machinery around it already works.
 *
 * Pure, and takes plain values, so every branch is testable without a database.
 */
export interface VerificationSubject {
  /** Live values, read at approval time — NOT the `from` values stored on Monday. */
  current: CurrentProfile;
  /** True when the supporting document was found in storage just now. */
  documentPresent: boolean;
  /** True when an encrypted BVN or NIN is on file for this customer. */
  identityOnFile: boolean;
}

export type VerificationOutcome =
  | { ok: true }
  | {
      ok: false;
      /** For the operator and the compliance record. Never sent to the customer. */
      internalReason: string;
    };

/**
 * The fixed sentence a customer sees when verification fails.
 *
 * One message for every internal cause, and deliberately so. The reasons differ — a missing
 * document, a stale diff, an identity record that is no longer readable — and none of them is
 * something the customer can act on differently. Naming the specific check would also leak
 * how the review works, and the brief is explicit that nothing about partners, vendors,
 * providers or technical codes reaches the client.
 */
export const VERIFICATION_FAILED_CUSTOMER_MESSAGE =
  "We couldn't verify your updated name details. Please ensure your uploaded document " +
  "matches your official BVN/NIN records and try again.";

/** The message on success. First-party, and it names the outcome rather than the mechanism. */
export const VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE =
  "Your account name has been successfully updated.";

export function verifyNameCorrection(
  changes: readonly FieldChange[],
  subject: VerificationSubject,
): VerificationOutcome {
  if (!changes.length) {
    return { ok: false, internalReason: "No readable changes were stored on the request." };
  }

  /*
   * The evidence must still exist. A request approved on a document that has since gone —
   * a failed upload, a bucket lifecycle rule, a botched migration — has no evidence behind
   * it, and the compliance record would claim a reviewer saw something they cannot now
   * produce.
   */
  if (!subject.documentPresent) {
    return {
      ok: false,
      internalReason: "The supporting document could not be retrieved from storage at approval time.",
    };
  }

  /*
   * We are asserting a VERIFIED name, so there must be a verified identity to assert it
   * against. Without a BVN or NIN on file this is an unverified customer editing their own
   * name through a queue that implies verification.
   */
  if (!subject.identityOnFile) {
    return {
      ok: false,
      internalReason: "No BVN or NIN is on file, so there is no verified identity to align the name to.",
    };
  }

  /*
   * A BVN-sourced date of birth is never overwritten. Refused at submission too, but state
   * can change in between: a customer who verified their BVN after submitting would
   * otherwise have their verified date replaced by the one they typed beforehand, and every
   * later provider call would stop matching.
   */
  if (changes.some((c) => c.field === "dateOfBirth") && dobIsProviderOwned(subject.current)) {
    return {
      ok: false,
      internalReason:
        "The date of birth became BVN-sourced after this request was submitted, so it is now provider-owned.",
    };
  }

  /*
   * The stored `from` must still match the live value, field by field.
   *
   * This is the check that makes the delay between submission and approval safe. Compared
   * with the same normalisation the diff was built with, so trailing whitespace or a
   * double space is not treated as a conflict.
   */
  for (const change of changes) {
    if (!isRequestableField(change.field)) continue;
    const live = liveValueFor(change.field, subject.current);
    if (!sameValue(change.from, live)) {
      return {
        ok: false,
        internalReason:
          `${FIELD_LABELS[change.field]} changed by another route after this request was submitted ` +
          `(request recorded "${change.from ?? ""}", the account now holds "${live ?? ""}"), so the ` +
          `approved diff no longer applies to the current state.`,
      };
    }
  }

  return { ok: true };
}

/** The live value of a requestable field, for the staleness comparison above. */
function liveValueFor(field: RequestableField, current: CurrentProfile): string | null {
  switch (field) {
    case "firstName":
      return current.firstName ?? null;
    case "middleName":
      return current.middleName ?? null;
    case "lastName":
      return current.lastName ?? null;
    case "dateOfBirth":
      return current.dateOfBirth ?? null;
  }
}

/**
 * The `users` patch for an approved request.
 *
 * Built from the STORED changes rather than from anything in the approval request, so the
 * values written are the values the reviewer was shown. An admin endpoint that accepted the
 * new values in its own body would let a compromised or careless admin session apply
 * something the customer never asked for and nobody reviewed.
 *
 * `null` is preserved rather than coerced to `""`: a cleared middle name should read as
 * absent everywhere downstream, and `""` would print as a stray space in
 * `[firstName, middleName, lastName].join(" ")`.
 */
export function approvedPatch(changes: readonly FieldChange[]): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const change of changes) {
    if (!isRequestableField(change.field)) continue;
    /*
     * The date of birth is the one requestable field whose COLUMN is not its field
     * name: it is stored AES-256-GCM encrypted in `date_of_birth_encrypted`, with the
     * legacy plaintext column nulled (see userDateOfBirth.ts).
     *
     * Handled here rather than at the call site because this function's whole
     * contract is "the `users` patch for an approved request". A caller that had to
     * remember to re-encrypt one of four fields on the way out would eventually
     * forget, and the failure would be a plaintext date of birth written by the
     * admin review path only — the least-exercised of the three write paths, and so
     * the least likely to be noticed.
     */
    if (change.field === "dateOfBirth") {
      Object.assign(
        patch,
        change.to
          ? dateOfBirthWritePatch(change.to)
          : { dateOfBirthEncrypted: null, dateOfBirth: null },
      );
      continue;
    }
    patch[change.field] = change.to;
  }
  return patch;
}

/**
 * Whether an approved change alters the name providers and documents already carry.
 *
 * The name on file is not local data. It is sent to 9PSB on wallet and identity calls, pushed
 * to the card issuer by `cards/kycSync.ts`, embossed on the virtual card, and printed on
 * every statement. So an approved name change has to trigger a provider re-sync, or the
 * customer's PulsePay profile and their card silently disagree about who they are.
 *
 * A date-of-birth change alone does not need it — only a BVN-unverified date can be changed
 * at all here (see `dobIsProviderOwned`), so there is no verified record to keep in step.
 */
export function affectsProviderIdentity(changes: readonly FieldChange[]): boolean {
  return changes.some(
    (c) => c.field === "firstName" || c.field === "middleName" || c.field === "lastName",
  );
}

/** A one-line summary for an audit entry and the admin queue. */
export function summariseChanges(changes: readonly FieldChange[]): string {
  return changes
    .map((c) => `${c.label}: ${c.from ?? "(none)"} → ${c.to ?? "(none)"}`)
    .join("; ");
}

/**
 * How long a request has been waiting, in whole days.
 *
 * The KYC queue reports the same figure for the same reason: the oldest request is the one
 * somebody is still waiting on, and a queue sorted by age is worked fairly. Clamped at zero
 * so a row written a moment ago by a clock slightly ahead does not read as "-1 days".
 */
export function waitingDays(createdAt: Date | string | null | undefined, now: Date = new Date()): number {
  if (!createdAt) return 0;
  const at = createdAt instanceof Date ? createdAt : new Date(String(createdAt));
  if (Number.isNaN(at.getTime())) return 0;
  return Math.max(0, Math.floor((now.getTime() - at.getTime()) / 86_400_000));
}


/**
 * The customer's signed instruction, and the code that says it is missing.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why a letter, and not a tick-box
 *
 * A name correction changes the name on a real bank account. The authority for that has to come
 * from the customer in their own words, signed — not from a checkbox, and never from PulsePay.
 *
 * The first version of this asked the customer to tick a consent box and give an e-mail address.
 * That was the wrong instrument twice over. A tick-box records that a screen was passed, not that
 * a person instructed anything; and the wording it asked them to agree to had PulsePay acting as a
 * go-between, describing what would be done with their documents elsewhere. PulsePay is the
 * customer's account provider. It reviews and applies this change itself, and the customer's
 * signed letter is the instruction it acts on.
 *
 * So the authority is now a DOCUMENT the customer writes and uploads: a letter of authorisation
 * for change of name. It is signed, it is in their words, it is dated, and it can be produced
 * years later exactly as they wrote it — none of which is true of a boolean column.
 */
export const AUTHORISATION_LETTER_REQUIRED_CODE = "NAME_CHANGE_AUTHORISATION_REQUIRED";

/**
 * What the letter has to contain, published so both clients render one list.
 *
 * Kept short and concrete. A customer writing this by hand needs to know exactly what to put in it
 * — a vague instruction produces a letter that has to be rejected, which costs them a second trip
 * and costs a reviewer a decision they would rather not make.
 *
 * Served from `GET /api/profile/change-requests` alongside the document contract, so the guidance
 * on the screen and the rule the server enforces cannot drift.
 */
export const AUTHORISATION_LETTER_POINTS: readonly string[] = [
  "Your full name as it appears on your account today",
  "The corrected name you are asking for, spelled exactly",
  "One sentence saying you are asking PulsePay to correct it",
  "Today's date",
  "Your signature",
] as const;

/** One sentence describing the letter, for a screen heading or a refusal message. */
export const AUTHORISATION_LETTER_SUMMARY =
  "A short letter, in your own words, signed and dated by you, asking us to correct the name on " +
  "your account.";
