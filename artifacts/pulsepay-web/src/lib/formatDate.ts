import { format } from "date-fns";

export function formatDate(
  value: string | number | Date | null | undefined,
  pattern: string,
  fallback = "—",
): string {
  if (value === null || value === undefined || value === "") return fallback;

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;

  try {
    return format(date, pattern);
  } catch {
    return fallback;
  }
}
