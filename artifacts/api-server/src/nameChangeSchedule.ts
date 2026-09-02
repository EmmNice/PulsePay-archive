/**
 * A name change takes an hour to take effect.
 *
 * ── Why a delay at all ──────────────────────────────────────────────────────────
 *
 * A customer's name is not a display preference. It is printed on statements, embossed
 * on the virtual card, sent to 9PSB on identity calls, and shown to anybody who does an
 * account-name enquiry before paying them. An instant rename is therefore an instant
 * change to what a stranger sees when they check who they are about to pay — which is
 * the last thing that should be able to change between a payer confirming a name and
 * sending the money.
 *
 * An hour is not a security boundary on its own. What it buys is a window in which the
 * change is visible, notified, and reversible by support before it has propagated
 * anywhere, instead of being discovered afterwards from a statement.
 *
 * ── Why the schedule lives on `users`, not on the change request ─────────────────
 *
 * There are two ways a name can legitimately change: an approved
 * `profile_change_requests` row, and the one-time `allowNameEdit` grant that lets a
 * customer type it themselves. Those are different tables and different endpoints, and
 * a delay implemented in one of them would simply mean the other is the fast path.
 * "How long does a name change take?" must not have two answers depending on which
 * internal route produced it.
 *
 * So the schedule is a property of the user, exactly like `deletionEffectiveAt` in
 * accountLifecycle.ts: whoever wants to change a name writes the intended name into the
 * pending columns with an effective time, and one promotion pass applies it.
 *
 * ── Why the COMPLETE name is stored, not a per-field diff ────────────────────────
 *
 * `pendingMiddleName = null` has to mean something, and there are two candidate
 * meanings: "I am not touching the middle name" and "delete the middle name". A
 * per-field patch cannot distinguish them without a sentinel value, and a sentinel in
 * a name column is a bug waiting for a customer actually called that.
 *
 * Storing the whole intended name removes the question. `pendingNameEffectiveAt` being
 * non-null is the only signal that a change is scheduled; when it fires, all three
 * fields are written verbatim. A cleared middle name is simply `null`, and it is
 * unambiguous because the other two are always present.
 */

/** How long a name change waits before it is visible. One hour, as specified. */
export const NAME_CHANGE_DELAY_MS = 60 * 60 * 1000;

/** The three fields that together make up a name. A change is to all of them at once. */
export interface NameTriple {
  firstName: string;
  middleName: string | null;
  lastName: string;
}

/** The pending-name columns as they exist on a `users` row. */
export interface ScheduledName {
  pendingFirstName: string | null;
  pendingMiddleName: string | null;
  pendingLastName: string | null;
  pendingNameEffectiveAt: Date | string | null;
}

/** Trimmed, whitespace-collapsed, and empty-as-absent — the comparison `users` sees. */
function norm(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ");
}

/** Do these two names differ in any field? Treats null and "" as the same absence. */
export function nameDiffers(a: NameTriple, b: NameTriple): boolean {
  return (
    norm(a.firstName) !== norm(b.firstName) ||
    norm(a.middleName) !== norm(b.middleName) ||
    norm(a.lastName) !== norm(b.lastName)
  );
}

/**
 * The `users` patch that schedules `desired` to take effect one hour from `now`.
 *
 * Returns `null` when the desired name already matches the current one. That is not an
 * optimisation: without it, saving a form without editing it would arm a scheduled
 * change, and the customer would be told their name changes at 4:32 when nothing is
 * changing. Worse, it would keep pushing the effective time out on every save.
 */
export function scheduleNamePatch(
  desired: NameTriple,
  current: NameTriple,
  now: Date = new Date(),
): Record<string, unknown> | null {
  if (!nameDiffers(desired, current)) return null;
  return {
    pendingFirstName: norm(desired.firstName),
    // Normalised to null rather than "" so "no middle name" has one representation.
    pendingMiddleName: norm(desired.middleName) || null,
    pendingLastName: norm(desired.lastName),
    pendingNameEffectiveAt: new Date(now.getTime() + NAME_CHANGE_DELAY_MS),
  };
}

/** Clears a scheduled change without applying it. Used when support cancels one. */
export function cancelNamePatch(): Record<string, unknown> {
  return {
    pendingFirstName: null,
    pendingMiddleName: null,
    pendingLastName: null,
    pendingNameEffectiveAt: null,
  };
}

/** Is there a scheduled name change on this row, and when does it land? */
export function scheduledNameOf(row: ScheduledName): { name: NameTriple; effectiveAt: Date } | null {
  if (!row.pendingNameEffectiveAt) return null;
  /*
   * `pendingFirstName`/`pendingLastName` are required for a promotion to be meaningful.
   * If the effective time is set but they are not, the row is corrupt rather than
   * scheduled — treated as "nothing scheduled" so it can never write an empty name onto
   * an account. `promoteDueNameChanges` clears such rows instead of applying them.
   */
  if (!row.pendingFirstName || !row.pendingLastName) return null;
  const effectiveAt =
    row.pendingNameEffectiveAt instanceof Date
      ? row.pendingNameEffectiveAt
      : new Date(row.pendingNameEffectiveAt);
  if (Number.isNaN(effectiveAt.getTime())) return null;
  return {
    name: {
      firstName: row.pendingFirstName,
      middleName: row.pendingMiddleName,
      lastName: row.pendingLastName,
    },
    effectiveAt,
  };
}

/** Has a scheduled change come due? */
export function nameChangeIsDue(row: ScheduledName, now: Date = new Date()): boolean {
  const scheduled = scheduledNameOf(row);
  return !!scheduled && scheduled.effectiveAt.getTime() <= now.getTime();
}

/**
 * The `users` patch that applies a due change and clears the schedule in the same
 * statement.
 *
 * One patch rather than "apply, then clear": two statements leave a window in which the
 * name is applied and still scheduled, and the next promotion pass would apply it
 * again. Applying a name twice is harmless, but it would send a second
 * "your name has been updated" notification and a second card re-sync every two
 * minutes, for ever.
 */
export function promoteNamePatch(row: ScheduledName): Record<string, unknown> | null {
  const scheduled = scheduledNameOf(row);
  if (!scheduled) return null;
  return {
    firstName: scheduled.name.firstName,
    middleName: scheduled.name.middleName,
    lastName: scheduled.name.lastName,
    ...cancelNamePatch(),
    updatedAt: new Date(),
  };
}

/** "at 4:32 PM" / "at 4:32 PM tomorrow" — for copy that has to say *when*. */
export function describeNameChangeTime(effectiveAt: Date, now: Date = new Date()): string {
  const time = effectiveAt.toLocaleTimeString("en-NG", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const sameDay = effectiveAt.toDateString() === now.toDateString();
  return sameDay ? `at ${time}` : `at ${time} tomorrow`;
}
