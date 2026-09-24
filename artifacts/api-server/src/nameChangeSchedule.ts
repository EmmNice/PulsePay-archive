export const NAME_CHANGE_DELAY_MS = 60 * 60 * 1000;

export interface NameTriple {
  firstName: string;
  middleName: string | null;
  lastName: string;
}

export interface ScheduledName {
  pendingFirstName: string | null;
  pendingMiddleName: string | null;
  pendingLastName: string | null;
  pendingNameEffectiveAt: Date | string | null;
}

function norm(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ");
}

export function nameDiffers(a: NameTriple, b: NameTriple): boolean {
  return (
    norm(a.firstName) !== norm(b.firstName) ||
    norm(a.middleName) !== norm(b.middleName) ||
    norm(a.lastName) !== norm(b.lastName)
  );
}

export function scheduleNamePatch(
  desired: NameTriple,
  current: NameTriple,
  now: Date = new Date(),
): Record<string, unknown> | null {
  if (!nameDiffers(desired, current)) return null;
  return {
    pendingFirstName: norm(desired.firstName),
    pendingMiddleName: norm(desired.middleName) || null,
    pendingLastName: norm(desired.lastName),
    pendingNameEffectiveAt: new Date(now.getTime() + NAME_CHANGE_DELAY_MS),
  };
}

export function cancelNamePatch(): Record<string, unknown> {
  return {
    pendingFirstName: null,
    pendingMiddleName: null,
    pendingLastName: null,
    pendingNameEffectiveAt: null,
  };
}

export function scheduledNameOf(row: ScheduledName): { name: NameTriple; effectiveAt: Date } | null {
  if (!row.pendingNameEffectiveAt) return null;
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

export function nameChangeIsDue(row: ScheduledName, now: Date = new Date()): boolean {
  const scheduled = scheduledNameOf(row);
  return !!scheduled && scheduled.effectiveAt.getTime() <= now.getTime();
}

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

export function describeNameChangeTime(effectiveAt: Date, now: Date = new Date()): string {
  const time = effectiveAt.toLocaleTimeString("en-NG", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const sameDay = effectiveAt.toDateString() === now.toDateString();
  return sameDay ? `at ${time}` : `at ${time} tomorrow`;
}
