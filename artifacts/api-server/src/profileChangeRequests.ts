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

/** PENDING is the only state a submission may create. */
export const CHANGE_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED", "WITHDRAWN"] as const;
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUSES)[number];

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
            "Your date of birth comes from your BVN record and cannot be changed here. " +
            "Please correct it with your bank first — it will update automatically afterwards.",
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
