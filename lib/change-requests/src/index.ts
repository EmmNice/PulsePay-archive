/**
 * Profile change requests — name and date-of-birth changes that need a reviewed decision.
 *
 * The rules, written once: which fields can be requested, what a valid request looks like, what each
 * server status means, and what a supporting document must be. Each app keeps only how it UPLOADS the
 * document, because a React Native file and a browser `File` are different objects.
 *
 * The two apps' copies had already drifted on something that matters. The server defines `PROCESSING`
 * as an in-flight status (`profileChangeRequests.ts` — IN_FLIGHT_STATUSES = PENDING, PROCESSING), and
 * only mobile knew it: web treated a PROCESSING request as not pending, so a customer could be shown
 * the form to raise a second request while the first was already being acted on. This copy is mobile's,
 * which matches the server.
 */
export const REQUESTABLE_FIELDS = ["firstName", "middleName", "lastName", "dateOfBirth"] as const;
export type RequestableField = (typeof REQUESTABLE_FIELDS)[number];

export const FIELD_LABELS: Record<RequestableField, string> = {
  firstName: "First name",
  middleName: "Middle name",
  lastName: "Last name",
  dateOfBirth: "Date of birth",
};

export const REASON_MIN_LENGTH = 10;
export const REASON_MAX_LENGTH = 500;

export const NAME_PATTERN = /^[\p{L}][\p{L}\p{M}\s'’.-]*$/u;
export const NAME_MAX_LENGTH = 60;

export interface ChangeRequestDraft {
  firstName: string;
  middleName: string;
  lastName: string;
  dateOfBirth: string;
  reason: string;
}

export interface CurrentDetails {
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
  dateOfBirth?: string | null;
}

export interface DraftedChange {
  field: RequestableField;
  label: string;
  from: string;
  to: string;
}

function norm(value: string | null | undefined): string {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

export function draftFromCurrent(current: CurrentDetails): ChangeRequestDraft {
  return {
    firstName: current.firstName ?? "",
    middleName: current.middleName ?? "",
    lastName: current.lastName ?? "",
    dateOfBirth: current.dateOfBirth ?? "",
    reason: "",
  };
}

export function changedFields(draft: ChangeRequestDraft, current: CurrentDetails): DraftedChange[] {
  const changes: DraftedChange[] = [];
  for (const field of REQUESTABLE_FIELDS) {
    const to = norm(draft[field]);
    const from = norm(current[field]);
    if (to === from) continue;
    changes.push({ field, label: FIELD_LABELS[field], from, to });
  }
  return changes;
}

export function requestPayload(
  draft: ChangeRequestDraft,
  current: CurrentDetails,
): { changes: Record<string, string>; reason: string } {
  const changes: Record<string, string> = {};
  for (const change of changedFields(draft, current)) changes[change.field] = change.to;
  return { changes, reason: norm(draft.reason) };
}

export type DraftProblem = { field: RequestableField | "reason"; message: string };

export function validateDraft(
  draft: ChangeRequestDraft,
  current: CurrentDetails,
): DraftProblem | null {
  const changes = changedFields(draft, current);
  if (!changes.length) {
    return { field: "firstName", message: "Change at least one detail before submitting." };
  }

  for (const change of changes) {
    if (change.field === "dateOfBirth") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(change.to)) {
        return { field: "dateOfBirth", message: "Enter your date of birth as YYYY-MM-DD." };
      }
      continue;
    }
    if (!change.to && change.field !== "middleName") {
      return { field: change.field, message: `${change.label} cannot be empty.` };
    }
    if (change.to.length > NAME_MAX_LENGTH) {
      return {
        field: change.field,
        message: `${change.label} must be ${NAME_MAX_LENGTH} characters or fewer.`,
      };
    }
    if (change.to && !NAME_PATTERN.test(change.to)) {
      return {
        field: change.field,
        message: `${change.label} may only contain letters, spaces, hyphens and apostrophes.`,
      };
    }
  }

  const reason = norm(draft.reason);
  if (reason.length < REASON_MIN_LENGTH) {
    return {
      field: "reason",
      message: `Please explain why this change is needed, in at least ${REASON_MIN_LENGTH} characters.`,
    };
  }
  if (reason.length > REASON_MAX_LENGTH) {
    return { field: "reason", message: `Keep the explanation under ${REASON_MAX_LENGTH} characters.` };
  }
  return null;
}

export type RequestStatus =
  | "PENDING"
  | "PROCESSING"
  | "APPROVED"
  | "REJECTED"
  | "WITHDRAWN";

export interface ChangeRequestSummary {
  id: number;
  status: RequestStatus | string;
  reason: string;
  reviewNote: string | null;
  reviewedAt: string | null;
  createdAt: string;
  documentType?: string | null;
  changes: Array<{ field: string; label: string; from: string | null; to: string | null }>;
}

export function statusPresentation(status: string): {
  label: string;
  detail: string;
  tone: "pending" | "approved" | "rejected" | "neutral";
} {
  switch (status) {
    case "PENDING":
      return {
        label: "Under review",
        detail: "We are checking this. Nothing has changed on your account yet.",
        tone: "pending",
      };
    case "PROCESSING":
      return {
        label: "Being processed",
        detail: "Your correction has been approved and is being applied. Nothing has changed yet.",
        tone: "pending",
      };
    case "APPROVED":
      return { label: "Approved", detail: "This change was approved.", tone: "approved" };
    case "REJECTED":
      return {
        label: "Declined",
        detail: "Nothing on your account was changed.",
        tone: "rejected",
      };
    case "WITHDRAWN":
      return { label: "Withdrawn", detail: "You cancelled this request.", tone: "neutral" };
    default:
      return { label: status, detail: "", tone: "neutral" };
  }
}

export function pendingRequest(
  requests: readonly ChangeRequestSummary[] | undefined,
): ChangeRequestSummary | null {
  return requests?.find((r) => r.status === "PENDING" || r.status === "PROCESSING") ?? null;
}

export function pendingReviewNotice(request: { status: string; createdAt: string }): string {
  const submitted = new Date(request.createdAt);
  const tail =
    request.status === "PROCESSING"
      ? "and has been approved. We are applying it to your account now."
      : "and is currently under review by our compliance team.";
  if (Number.isNaN(submitted.getTime())) {
    return request.status === "PROCESSING"
      ? "Your request has been approved. We are applying it to your account now."
      : "Your request is currently under review by our compliance team.";
  }
  const date = submitted.toLocaleDateString(undefined, {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return `Your request was submitted on ${date} ${tail}`;
}

export function approvedChangeNotYetVisible(
  requests: readonly ChangeRequestSummary[] | undefined,
  current: CurrentDetails,
  scheduled?: ScheduledNameChange | null,
): ChangeRequestSummary | null {
  const approved = requests?.find((r) => r.status === "APPROVED");
  if (!approved) return null;

  if (scheduled) return null;

  const shown: Record<string, string | null> = {
    firstName: current.firstName ?? "",
    middleName: current.middleName ?? "",
    lastName: current.lastName ?? "",
    dateOfBirth: current.dateOfBirth ?? "",
  };

  const stale = approved.changes.some((change) => {
    if (!(change.field in shown)) return false;
    return (change.to ?? "").trim() !== (shown[change.field] ?? "").trim();
  });

  return stale ? approved : null;
}

export const NAME_CHANGE_DELAY_MS = 60 * 60 * 1000;

export interface ScheduledNameChange {
  firstName: string;
  middleName: string | null;
  lastName: string;
  effectiveAt: Date;
}

export function scheduledNameChangeOf(
  user:
    | {
        pendingFirstName?: string | null;
        pendingMiddleName?: string | null;
        pendingLastName?: string | null;
        pendingNameEffectiveAt?: string | Date | null;
      }
    | null
    | undefined,
): ScheduledNameChange | null {
  if (!user?.pendingNameEffectiveAt) return null;
  if (!user.pendingFirstName || !user.pendingLastName) return null;
  const effectiveAt =
    user.pendingNameEffectiveAt instanceof Date
      ? user.pendingNameEffectiveAt
      : new Date(user.pendingNameEffectiveAt);
  if (Number.isNaN(effectiveAt.getTime())) return null;
  return {
    firstName: user.pendingFirstName,
    middleName: user.pendingMiddleName ?? null,
    lastName: user.pendingLastName,
    effectiveAt,
  };
}

export function scheduledNameText(scheduled: ScheduledNameChange): string {
  return [scheduled.firstName, scheduled.middleName, scheduled.lastName]
    .filter((part) => !!part && part.trim().length > 0)
    .join(" ");
}

export function describeNameChangeTime(effectiveAt: Date, now: Date = new Date()): string {
  const time = effectiveAt.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const sameDay = effectiveAt.toDateString() === now.toDateString();
  return sameDay ? `at ${time}` : `at ${time} tomorrow`;
}

export function nameChangeCountdown(effectiveAt: Date, now: Date = new Date()): string {
  const ms = effectiveAt.getTime() - now.getTime();
  if (ms <= 0) return "any moment now";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return "in less than a minute";
  if (minutes < 60) return `in about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours <= 1 ? "in about an hour" : `in about ${hours} hours`;
}

export function scheduledNameIsDue(
  scheduled: ScheduledNameChange | null | undefined,
  now: Date = new Date(),
): boolean {
  return !!scheduled && scheduled.effectiveAt.getTime() <= now.getTime();
}

export const OUTCOME_VISIBLE_MS: Record<"APPROVED" | "REJECTED", number> = {
  APPROVED: 24 * 60 * 60 * 1000,
  REJECTED: 30 * 24 * 60 * 60 * 1000,
};

export function outcomeStillRelevant(
  request: ChangeRequestSummary | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!request) return false;
  const window = OUTCOME_VISIBLE_MS[request.status as "APPROVED" | "REJECTED"];
  if (!window) return false;
  if (!request.reviewedAt) return true;
  const decidedAt = new Date(request.reviewedAt);
  if (Number.isNaN(decidedAt.getTime())) return true;
  return now.getTime() - decidedAt.getTime() < window;
}

export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;

export const DOCUMENT_ACCEPTED_EXTENSIONS = [".png", ".jpg", ".jpeg", ".pdf"] as const;

export const DOCUMENT_TYPE_OPTIONS = [
  { value: "NIN_SLIP", label: "NIN slip" },
  { value: "VOTERS_CARD", label: "Voter's card" },
  { value: "PASSPORT", label: "International passport" },
  { value: "DRIVERS_LICENCE", label: "Driver's licence" },
  { value: "COURT_AFFIDAVIT", label: "Court affidavit" },
  { value: "OTHER", label: "Other supporting document" },
] as const;

export type DocumentTypeValue = (typeof DOCUMENT_TYPE_OPTIONS)[number]["value"];

export function validateDocument(
  file: { name: string; size?: number } | null,
  documentType: string,
): { message: string } | null {
  if (!file) {
    return {
      message:
        "Attach proof of the correction — a photo of your NIN slip, voter's card, passport or court affidavit.",
    };
  }

  const problem = attachedFileProblem(file);
  if (problem) return problem;

  if (!DOCUMENT_TYPE_OPTIONS.some((o) => o.value === documentType)) {
    return { message: "Choose what kind of document you are attaching." };
  }

  return null;
}

function attachedFileProblem(file: { name: string; size?: number }): { message: string } | null {
  const lowered = file.name.toLowerCase();
  const extension = lowered.slice(lowered.lastIndexOf("."));
  if (!lowered.includes(".") || !DOCUMENT_ACCEPTED_EXTENSIONS.includes(extension as any)) {
    return { message: "That file type is not accepted. Use a PNG, JPG or PDF." };
  }

  if (typeof file.size === "number" && file.size > DOCUMENT_MAX_BYTES) {
    return { message: "That file is larger than 5 MB. Try a smaller photo, or a PDF." };
  }

  return null;
}

export const AUTHORISATION_LETTER_SUMMARY =
  "A short letter, in your own words, signed and dated by you, asking us to correct the name on " +
  "your account.";

export const AUTHORISATION_LETTER_POINTS = [
  "Your full name as it appears on your account today",
  "The corrected name you are asking for, spelled exactly",
  "One sentence saying you are asking PulsePay to correct it",
  "Today's date",
  "Your signature",
] as const;

export function validateAuthorisationLetter(
  file: { name: string; size?: number } | null,
): { message: string } | null {
  if (!file) {
    return {
      message:
        "Attach your signed letter of authorisation — a photo or scan of the letter asking us to correct your name.",
    };
  }
  return attachedFileProblem(file);
}
