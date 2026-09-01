/**
 * Asking for a personal detail to be corrected — the client's half.
 *
 * ## What the screen used to offer
 *
 * Nothing, unless an administrator had already set `allowNameEdit`. The Personal details page
 * showed five read-only rows and a name form that was hidden the rest of the time, so a
 * customer whose surname was misspelled had no way to say so from inside the product. The
 * reported complaint was exactly that: the screen does not look like somewhere you can change
 * your name, and you cannot, until support grants it.
 *
 * ## Why the validation is duplicated from the server
 *
 * It is not duplicated as authority — the server re-validates everything and is the only thing
 * that decides. It is duplicated for latency: telling somebody "a middle name cannot contain
 * digits" after a round trip, having cleared their form, is worse than telling them as they
 * type. The rules are kept deliberately narrow and identical in shape to
 * `api-server/src/profileChangeRequests.ts` so the two cannot diverge in a way the customer
 * would notice, and a test asserts the name pattern matches.
 *
 * The one rule NOT reimplemented here is whether the date of birth is owned by the BVN record.
 * That depends on `dateOfBirthSource`, which is a fact about the account rather than about the
 * input, and the server refuses it with a message naming the actual remedy. Guessing at it
 * client-side would mean two places deciding when a customer may correct their own birthday.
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

export type RequestStatus = "PENDING" | "APPROVED" | "REJECTED" | "WITHDRAWN";

export interface ChangeRequestSummary {
  id: number;
  status: RequestStatus | string;
  reason: string;
  reviewNote: string | null;
  reviewedAt: string | null;
  createdAt: string;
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
    case "APPROVED":
      return { label: "Approved", detail: "This change has been applied.", tone: "approved" };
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
  return requests?.find((r) => r.status === "PENDING") ?? null;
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
): ChangeRequestSummary | null {
  const approved = requests?.find((r) => r.status === "APPROVED");
  if (!approved) return null;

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
