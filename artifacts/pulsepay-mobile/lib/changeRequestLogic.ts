/**
 * Asking for a personal detail to be corrected — the mobile client's half.
 *
 * Mirrored from `pulsepay-web/src/features/profile/changeRequestLogic.ts`. There is no shared
 * package between the two clients, which is the established arrangement in this repo — see the
 * same note on FIN_OPENER_GROUPS in lib/aiLogic.ts. The rules are kept identical in shape to
 * `api-server/src/profileChangeRequests.ts`, which is the only authority; these exist so the
 * customer is told about a bad value as they type rather than after a round trip that clears
 * their form.
 *
 * The one rule deliberately NOT reimplemented is whether the date of birth is owned by the BVN
 * record. That depends on `dateOfBirthSource`, a fact about the account rather than the input,
 * and the server refuses it with a message naming the actual remedy — correct it with your
 * bank. Two places deciding when somebody may change their own birthday would eventually
 * disagree.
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

/**
 * Letters, marks, spaces, hyphens, apostrophes and periods — not `[A-Za-z]`.
 *
 * Mirrors NAME_PATTERN in api-server/src/profileChangeRequests.ts. Nigerian names carry
 * hyphens and apostrophes, and Yoruba and Igbo names carry diacritics, so an ASCII-only
 * pattern would reject `Ọláwálé` and `N'guessan` — a bug visible only to some customers,
 * which is the worst kind.
 */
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

/** Same normalisation the server applies, so the diff below matches its verdict. */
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

/**
 * Only the fields the customer actually altered.
 *
 * The form is pre-filled with current values, so sending all four would ask a reviewer to
 * approve three no-ops — and the server rejects a request whose every field already matches,
 * which would read to the customer as the form being broken.
 */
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

/** The `changes` object to POST, built only from what altered. */
export function requestPayload(
  draft: ChangeRequestDraft,
  current: CurrentDetails,
): { changes: Record<string, string>; reason: string } {
  const changes: Record<string, string> = {};
  for (const change of changedFields(draft, current)) changes[change.field] = change.to;
  return { changes, reason: norm(draft.reason) };
}

export type DraftProblem = { field: RequestableField | "reason"; message: string };

/**
 * Why the form cannot be submitted yet, or null.
 *
 * Returns the FIRST problem rather than a list, so the screen shows one clear thing to fix
 * instead of a wall of red on a form somebody is still filling in.
 */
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
    // A middle name may be cleared — that is a real request, not an empty field.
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
  /**
   * The human label of the attached proof — "NIN slip", never the storage key.
   *
   * The server deliberately sends the label rather than a URL: a standing link to somebody's
   * identity document is a disclosure that cannot be revoked, so admins fetch it through a
   * short-lived tokenised route instead and the customer's own copy is only ever a name.
   */
  documentType?: string | null;
  changes: Array<{ field: string; label: string; from: string | null; to: string | null }>;
}

/**
 * What the customer is told about a request's state.
 *
 * `tone` drives the styling. `WITHDRAWN` is deliberately neutral rather than negative: the
 * customer did it themselves, and colouring their own action as a failure is the sort of
 * detail that makes an app feel like it is telling you off.
 */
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
      /*
       * Approved by a reviewer, and the platform is now checking its own preconditions
       * before anything is written. Deliberately NOT called "Approved": nothing has changed
       * yet and the request can still be declined, so borrowing the approved wording would
       * be a claim the customer might later see contradicted.
       */
      return {
        label: "Being processed",
        detail: "Your correction has been approved and is being applied. Nothing has changed yet.",
        tone: "pending",
      };
    case "APPROVED":
      /*
       * "Approved", not "applied". A name change is armed on approval and becomes visible
       * an hour later, so this copy must be true for that whole hour — the screen adds the
       * "shows on your account at 4:32" line itself from `scheduledNameChangeOf`. Claiming
       * it had been applied is what put "This change has been applied" directly above the
       * old name.
       */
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
      // A status this build does not know about. Never claim it succeeded.
      return { label: status, detail: "", tone: "neutral" };
  }
}

/** The one in flight, if any. At most one can exist — the server enforces it with an index. */
export function pendingRequest(
  requests: readonly ChangeRequestSummary[] | undefined,
): ChangeRequestSummary | null {
  /*
   * PROCESSING counts, and that is what keeps the form locked at the right moment.
   *
   * A request that has been approved and is being verified is still in flight — the server's
   * one-in-flight index says so too. If this only matched PENDING, the screen would flip back
   * to the editable form the instant a reviewer clicked approve, inviting the customer to
   * submit a second correction against a name that is already mid-change.
   */
  return requests?.find((r) => r.status === "PENDING" || r.status === "PROCESSING") ?? null;
}

/**
 * The sentence shown on the locked form while a request is in flight.
 *
 * Carries the submission date because "under review" on its own gives a customer no way to
 * judge whether to wait or to chase it — a request submitted this morning and one submitted
 * three weeks ago look identical otherwise.
 *
 * PROCESSING gets its own sentence rather than reusing the review wording. By then a reviewer
 * HAS looked at it, and repeating "under review by our compliance team" would be telling the
 * customer something that had stopped being true.
 */
export function pendingReviewNotice(request: { status: string; createdAt: string }): string {
  const submitted = new Date(request.createdAt);
  const tail =
    request.status === "PROCESSING"
      ? "and has been approved. We are applying it to your account now."
      : "and is currently under review by our compliance team.";
  /*
   * A missing or unparseable timestamp drops the date clause rather than rendering
   * "submitted on Invalid Date". The status is the part the customer needs; the date is
   * the part that is nice to have.
   */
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


/**
 * An approved change whose new values are NOT what the app is currently showing.
 *
 * ## The bug this exists to detect
 *
 * Approval happens server-side and out of band: an administrator reviews the request and
 * `POST /api/admin/profile-change-requests/:id/review` writes `users.firstName` itself. The
 * customer's app is not involved and is not told.
 *
 * Both clients then invalidated only the change-request list. Nothing refreshed the cached
 * auth user. So the profile screen would show "Approved — This change has been applied"
 * directly above a name that was still the old one, for as long as the cached user survived.
 *
 * That is exactly the report: "user can't even edit their name if they are granted". The
 * change HAD been applied — in the database. The app was showing a stale copy and, worse,
 * asserting success next to the evidence against it.
 *
 * Returning the mismatch rather than just "is there an approved request" matters: it means
 * the caller refreshes only when the screen is actually wrong, so a customer whose name has
 * been correct for six months does not re-fetch their profile every time they open it.
 */
export function approvedChangeNotYetVisible(
  requests: readonly ChangeRequestSummary[] | undefined,
  current: CurrentDetails,
  scheduled?: ScheduledNameChange | null,
): ChangeRequestSummary | null {
  const approved = requests?.find((r) => r.status === "APPROVED");
  if (!approved) return null;

  /*
   * A change that is APPROVED but not due yet is not stale — it is waiting, and the
   * screen is showing the correct name for right now.
   *
   * This guard is what stops the delay from resurrecting the original bug. The caller
   * refreshes once per approval id; with an hour-long delay the mismatch would persist
   * for that hour, the one-shot would fire immediately, refetch, still see the old name,
   * and never retry — leaving "Approved" above the old name with nothing left to correct
   * it. Treating an armed schedule as "not stale" means the refresh happens when the
   * change actually lands.
   */
  if (scheduled) return null;

  const shown: Record<string, string | null> = {
    firstName: current.firstName ?? "",
    middleName: current.middleName ?? "",
    lastName: current.lastName ?? "",
    dateOfBirth: current.dateOfBirth ?? "",
  };

  const stale = approved.changes.some((change) => {
    // Only the fields this build knows how to display. An unknown field cannot be
    // compared, and guessing it is stale would refresh forever.
    if (!(change.field in shown)) return false;
    // `null` and `""` are the same absence — a cleared middle name must not read as a
    // permanent mismatch and cause a refresh loop.
    return (change.to ?? "").trim() !== (shown[change.field] ?? "").trim();
  });

  return stale ? approved : null;
}

/**
 * How long a name change waits before it is visible.
 *
 * Mirrors `NAME_CHANGE_DELAY_MS` in api-server/src/nameChangeSchedule.ts, which is the
 * authority. Duplicated here only so the client can say how long the wait will be before
 * the server has told it; a test asserts the two agree.
 */
export const NAME_CHANGE_DELAY_MS = 60 * 60 * 1000;

/** A name change that has been authorised but is not live yet. */
export interface ScheduledNameChange {
  firstName: string;
  middleName: string | null;
  lastName: string;
  effectiveAt: Date;
}

/**
 * The scheduled name change on the signed-in user, if there is one.
 *
 * Reads the `pendingName*` columns that `toSafeUser` passes through. Mirrors
 * `scheduledNameOf` on the server, including its refusal to report a schedule whose name
 * is missing: an effective time with no name is a corrupt row, and rendering "your name
 * becomes  at 4:32" is worse than rendering nothing.
 */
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

/** The whole scheduled name, as one string, for showing what it will become. */
export function scheduledNameText(scheduled: ScheduledNameChange): string {
  return [scheduled.firstName, scheduled.middleName, scheduled.lastName]
    .filter((part) => !!part && part.trim().length > 0)
    .join(" ");
}

/**
 * "at 4:32 PM" / "at 4:32 PM tomorrow".
 *
 * A clock time rather than a duration for the copy that has to be re-read later: a
 * customer who reopens the screen twenty minutes on is not helped by a banner that still
 * says "in about an hour", but "at 4:32 PM" is still exactly right.
 */
export function describeNameChangeTime(effectiveAt: Date, now: Date = new Date()): string {
  const time = effectiveAt.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const sameDay = effectiveAt.toDateString() === now.toDateString();
  return sameDay ? `at ${time}` : `at ${time} tomorrow`;
}

/**
 * "in about 45 minutes" — the relative form, for the moment just after saving.
 *
 * Never counts below zero: once the effective time has passed the sweep may not have run
 * yet (it runs every two minutes), and "in -1 minutes" is the kind of detail that makes a
 * bank app feel unfinished.
 */
export function nameChangeCountdown(effectiveAt: Date, now: Date = new Date()): string {
  const ms = effectiveAt.getTime() - now.getTime();
  if (ms <= 0) return "any moment now";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return "in less than a minute";
  if (minutes < 60) return `in about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours <= 1 ? "in about an hour" : `in about ${hours} hours`;
}

/** Has a scheduled change come due, so the screen should refetch the user? */
export function scheduledNameIsDue(
  scheduled: ScheduledNameChange | null | undefined,
  now: Date = new Date(),
): boolean {
  return !!scheduled && scheduled.effectiveAt.getTime() <= now.getTime();
}

/**
 * How long a decided request stays on screen.
 *
 * ## Why this is not "for ever"
 *
 * The outcome card had no lifetime at all: `lastDecided` was simply the newest decided
 * row in a twenty-row history, so "Approved" sat on the profile screen permanently. A
 * customer who corrected their name in March was still being told about it in September,
 * and the reported symptom was the plainer version of that — finishing an update and
 * still seeing the notice about it afterwards.
 *
 * ## Why the two statuses differ
 *
 * An approval is a confirmation: once the new name is visible on the screen above it, the
 * card is telling the customer something they can already see. A day is generous.
 *
 * A decline is actionable — it carries the reviewer's reason, and it is the only place
 * that reason exists in the app. It outlives the email deliberately, so it keeps for a
 * month.
 */
export const OUTCOME_VISIBLE_MS: Record<"APPROVED" | "REJECTED", number> = {
  APPROVED: 24 * 60 * 60 * 1000,
  REJECTED: 30 * 24 * 60 * 60 * 1000,
};

/** Should this decided request still be shown? */
export function outcomeStillRelevant(
  request: ChangeRequestSummary | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!request) return false;
  const window = OUTCOME_VISIBLE_MS[request.status as "APPROVED" | "REJECTED"];
  // A status with no window (PENDING, WITHDRAWN, or one this build does not know) is not
  // an outcome and is not shown by the outcome card.
  if (!window) return false;
  /*
   * No `reviewedAt` means the server did not record when this was decided. Shown rather
   * than hidden: a decline whose reason is dropped because of a missing timestamp is a
   * customer who never learns why, which is worse than a card that lingers.
   */
  if (!request.reviewedAt) return true;
  const decidedAt = new Date(request.reviewedAt);
  if (Number.isNaN(decidedAt.getTime())) return true;
  return now.getTime() - decidedAt.getTime() < window;
}



/* ────────────────────────────────────────────────────────────────────────────
 * The supporting document
 *
 * A reviewer is being asked to change the name on a bank account. Until now the only
 * evidence was the sentence in `reason`, which is a decision nobody should have to make.
 *
 * These limits MIRROR the server's — `kycUpload` accepts .jpg/.jpeg/.png/.pdf/.webp up to
 * 5 MB — and they are here only so the customer is told before a 5 MB upload fails rather
 * than after. The server remains the authority, and also sends this contract on
 * `GET /api/profile/change-requests` under `supportingDocument`.
 *
 * ## Why this is not `lib/kycLogic.ts`'s `isAcceptedDocumentName`
 *
 * That helper backs the Tier-3 proof-of-address upload and accepts `.webp`. This list does
 * not, because the copy on both clients promises "PNG, JPG, PDF" and the two rules are
 * allowed to differ — a correction document is read by a compliance reviewer, an address
 * document by a different process. Sharing the helper would silently widen one of them the
 * next time the other changed.
 * ──────────────────────────────────────────────────────────────────────────── */

export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;

/** Extensions, not MIME types — the server's multer filter validates on extension. */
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

/**
 * Whether an attached file is acceptable, or why not.
 *
 * Takes the structural `{ name, size }` rather than a platform file type, so the same rule
 * runs against an `expo-image-picker` asset here and a DOM `File` on web. `size` is optional
 * because `ImagePicker` does not always report `fileSize` — an unknown size is allowed
 * through to the server rather than refused, since refusing a file we cannot measure would
 * block a legitimate upload on the basis of a missing field.
 *
 * Returns the FIRST problem, matching `validateDraft`, so the form shows one thing to fix.
 */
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

/**
 * The format and size rules, shared by both attachments.
 *
 * Extracted when the letter of authorisation became a second upload. Two copies of "is this a PNG
 * under 5 MB" would drift the first time the ceiling moved, and they would drift silently — the
 * server would refuse one attachment and accept the other, with the customer told only after the
 * upload finished.
 */
function attachedFileProblem(file: { name: string; size?: number }): { message: string } | null {
  const lowered = file.name.toLowerCase();
  const extension = lowered.slice(lowered.lastIndexOf("."));
  if (!lowered.includes(".") || !DOCUMENT_ACCEPTED_EXTENSIONS.includes(extension as any)) {
    return { message: "That file type is not accepted. Use a PNG, JPG or PDF." };
  }

  /*
   * Checked before the upload starts. A 5 MB ceiling enforced only by the server means a
   * customer on Nigerian mobile data uploads a 12 MB photo, waits, and is then told no.
   */
  if (typeof file.size === "number" && file.size > DOCUMENT_MAX_BYTES) {
    return { message: "That file is larger than 5 MB. Try a smaller photo, or a PDF." };
  }

  return null;
}

/* ────────────────────────────────────────────────────────────────────────────
 * The letter of authorisation
 *
 * The customer's own signed instruction to correct the name on their account. Mirrors the
 * server's `AUTHORISATION_LETTER_*` exports so the screen can render guidance before the
 * contract has loaded; `GET /api/profile/change-requests` sends the authoritative copy under
 * `authorisationLetter`, and a parity test pins these equal to the server's.
 *
 * This replaced a consent tick-box and an e-mail field. A tick-box records that a screen was
 * passed, not that anybody instructed anything — and the statement it asked customers to agree
 * to described PulsePay sending their documents to a third party, which is not what happens.
 * PulsePay holds the account and makes the correction itself, so the authority it needs is a
 * letter addressed to PulsePay.
 * ──────────────────────────────────────────────────────────────────────────── */

/** One sentence describing the letter. */
export const AUTHORISATION_LETTER_SUMMARY =
  "A short letter, in your own words, signed and dated by you, asking us to correct the name on " +
  "your account.";

/** What the letter has to contain. Rendered as a checklist next to the attach button. */
export const AUTHORISATION_LETTER_POINTS = [
  "Your full name as it appears on your account today",
  "The corrected name you are asking for, spelled exactly",
  "One sentence saying you are asking PulsePay to correct it",
  "Today's date",
  "Your signature",
] as const;

/**
 * Is the attached letter acceptable, or why not?
 *
 * Only its format and size are checked. Whether the letter SAYS what it needs to say is a human
 * judgement a reviewer makes — attempting it here would mean either OCR or a form that pretends to
 * have read a photograph, and refusing a valid letter because a check misread it is worse than
 * passing an incomplete one to somebody who will notice.
 */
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

/**
 * The multipart body for a correction request.
 *
 * ## Why the file part looks wrong
 *
 * React Native's `FormData` takes `{ uri, name, type }` where the DOM takes a `Blob`, and
 * streams the file off disk — so a 5 MB document is never held in JS memory. The cast is
 * the documented shape difference, not a workaround; `lib/api.ts`'s `upload` helper does
 * the same thing for the Tier-3 address document.
 *
 * `changes` goes in as a JSON string because every multipart field is a string; the server
 * accepts either an object or a JSON string and parses it back. Built here rather than in
 * the screen so the shape is testable without React Native loaded — vitest cannot parse a
 * module that imports `react-native`, which is why this file has no RN imports at all.
 */
export function requestFormData(
  draft: ChangeRequestDraft,
  current: CurrentDetails,
  document: { uri: string; name: string; type: string },
  documentType: string,
  /**
   * The customer's signed letter of authorisation. Required by the server.
   *
   * Optional in the SIGNATURE only, so the parameter can be added without breaking a caller
   * mid-edit; a request without it is refused with `NAME_CHANGE_AUTHORISATION_REQUIRED`, and
   * `validateAuthorisationLetter` is what stops the form reaching that point.
   */
  authorisationLetter?: { uri: string; name: string; type: string } | null,
): FormData {
  const { changes, reason } = requestPayload(draft, current);
  const form = new FormData();
  form.append("changes", JSON.stringify(changes));
  form.append("reason", reason);
  form.append("documentType", documentType);
  // Named `document`, matching the `document` field on the server's multer `.fields([...])`.
  form.append("document", document as unknown as Blob);
  if (authorisationLetter) {
    form.append("authorisationLetter", authorisationLetter as unknown as Blob);
  }
  return form;
}
