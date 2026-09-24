import { validateDateOfBirth } from "./onboarding.js";
import { dateOfBirthWritePatch } from "./userDateOfBirth.js";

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

export const CHANGE_REQUEST_STATUSES = [
  "PENDING",
  "PROCESSING",
  "APPROVED",
  "REJECTED",
  "WITHDRAWN",
] as const;
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUSES)[number];

export const IN_FLIGHT_STATUSES: readonly ChangeRequestStatus[] = ["PENDING", "PROCESSING"];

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

export const SUPPORTING_DOCUMENT_REQUIRED_CODE = "SUPPORTING_DOCUMENT_REQUIRED";

export const REASON_MIN_LENGTH = 10;
export const REASON_MAX_LENGTH = 500;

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
  dateOfBirthSource?: string | null;
}

export type ValidationResult =
  | { ok: true; changes: FieldChange[]; reason: string }
  | { ok: false; message: string; field?: RequestableField };

export function dobIsProviderOwned(profile: CurrentProfile): boolean {
  return String(profile.dateOfBirthSource ?? "").toUpperCase() === "BVN";
}

const NAME_PATTERN = /^[\p{L}][\p{L}\p{M}\s'’.-]*$/u;
const NAME_MAX_LENGTH = 60;

export function validateName(
  field: RequestableField,
  raw: unknown,
  { required }: { required: boolean },
): { ok: true; value: string | null } | { ok: false; message: string } {
  const value = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!value) {
    if (required) return { ok: false, message: `${FIELD_LABELS[field]} cannot be empty.` };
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

function sameValue(a: string | null, b: string | null): boolean {
  return (a ?? "").trim() === (b ?? "").trim();
}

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
            "Please have it corrected where you enrolled your BVN — it will update automatically " +
            "afterwards.",
        };
      }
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

export interface VerificationSubject {
  current: CurrentProfile;
  documentPresent: boolean;
  identityOnFile: boolean;
}

export type VerificationOutcome =
  | { ok: true }
  | {
      ok: false;
      internalReason: string;
    };

export const VERIFICATION_FAILED_CUSTOMER_MESSAGE =
  "We couldn't verify your updated name details. Please ensure your uploaded document " +
  "matches your official BVN/NIN records and try again.";

export const VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE =
  "Your account name has been successfully updated.";

export function verifyNameCorrection(
  changes: readonly FieldChange[],
  subject: VerificationSubject,
): VerificationOutcome {
  if (!changes.length) {
    return { ok: false, internalReason: "No readable changes were stored on the request." };
  }

  if (!subject.documentPresent) {
    return {
      ok: false,
      internalReason: "The supporting document could not be retrieved from storage at approval time.",
    };
  }

  if (!subject.identityOnFile) {
    return {
      ok: false,
      internalReason: "No BVN or NIN is on file, so there is no verified identity to align the name to.",
    };
  }

  if (changes.some((c) => c.field === "dateOfBirth") && dobIsProviderOwned(subject.current)) {
    return {
      ok: false,
      internalReason:
        "The date of birth became BVN-sourced after this request was submitted, so it is now provider-owned.",
    };
  }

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

export function approvedPatch(changes: readonly FieldChange[]): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const change of changes) {
    if (!isRequestableField(change.field)) continue;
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

export function affectsProviderIdentity(changes: readonly FieldChange[]): boolean {
  return changes.some(
    (c) => c.field === "firstName" || c.field === "middleName" || c.field === "lastName",
  );
}

export function summariseChanges(changes: readonly FieldChange[]): string {
  return changes
    .map((c) => `${c.label}: ${c.from ?? "(none)"} → ${c.to ?? "(none)"}`)
    .join("; ");
}

export function waitingDays(createdAt: Date | string | null | undefined, now: Date = new Date()): number {
  if (!createdAt) return 0;
  const at = createdAt instanceof Date ? createdAt : new Date(String(createdAt));
  if (Number.isNaN(at.getTime())) return 0;
  return Math.max(0, Math.floor((now.getTime() - at.getTime()) / 86_400_000));
}

export const AUTHORISATION_LETTER_REQUIRED_CODE = "NAME_CHANGE_AUTHORISATION_REQUIRED";

export const AUTHORISATION_LETTER_POINTS: readonly string[] = [
  "Your full name as it appears on your account today",
  "The corrected name you are asking for, spelled exactly",
  "One sentence saying you are asking PulsePay to correct it",
  "Today's date",
  "Your signature",
] as const;

export const AUTHORISATION_LETTER_SUMMARY =
  "A short letter, in your own words, signed and dated by you, asking us to correct the name on " +
  "your account.";
