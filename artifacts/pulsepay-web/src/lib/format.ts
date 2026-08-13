/**
 * Canonical formatting helpers for PulsePay.
 *
 * The audit found 85+ ad-hoc `toLocaleString` calls across the app using six
 * different option sets, so the same amount could render as "1,000",
 * "1,000.00" or "1000" on different screens. Everything money-, date- or
 * reference-shaped must go through this module.
 *
 * Amounts arriving from the API are naira values that may be typed as
 * `number` or as a decimal `string` (Postgres numeric columns serialise to
 * strings). Every helper here accepts both and fails visibly rather than
 * silently rendering "NaN".
 */

export const NAIRA = "\u20A6";

/** Parse an API amount into a finite number, or null if it is not usable. */
export function toAmount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Format an amount with the naira symbol.
 * Kobo are always shown for exact financial figures (balances, fees, totals)
 * because a customer reading "₦1,000" cannot tell it apart from "₦1,000.40".
 */
export function formatNaira(
  value: unknown,
  opts: { kobo?: boolean; signed?: boolean } = {},
): string {
  const { kobo = true, signed = false } = opts;
  const n = toAmount(value);
  if (n === null) return "\u2014";
  const abs = Math.abs(n);
  const body = abs.toLocaleString("en-NG", {
    minimumFractionDigits: kobo ? 2 : 0,
    maximumFractionDigits: kobo ? 2 : 0,
  });
  const sign = signed ? (n < 0 ? "\u2212" : "+") : n < 0 ? "\u2212" : "";
  return `${sign}${NAIRA}${body}`;
}

/** Format without the currency symbol (for use next to a separate ₦ glyph). */
export function formatAmount(value: unknown, kobo = true): string {
  const n = toAmount(value);
  if (n === null) return "\u2014";
  return Math.abs(n).toLocaleString("en-NG", {
    minimumFractionDigits: kobo ? 2 : 0,
    maximumFractionDigits: kobo ? 2 : 0,
  });
}

/** Compact form for charts and summary tiles: ₦1.2m, ₦840k. */
export function formatNairaCompact(value: unknown): string {
  const n = toAmount(value);
  if (n === null) return "\u2014";
  const abs = Math.abs(n);
  const sign = n < 0 ? "\u2212" : "";
  if (abs >= 1_000_000_000) return `${sign}${NAIRA}${(abs / 1_000_000_000).toFixed(abs >= 10_000_000_000 ? 0 : 1)}b`;
  if (abs >= 1_000_000) return `${sign}${NAIRA}${(abs / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}m`;
  if (abs >= 1_000) return `${sign}${NAIRA}${(abs / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  return `${sign}${NAIRA}${abs.toFixed(0)}`;
}

/* -------------------------------------------------------------------------- */
/* Dates                                                                      */
/* -------------------------------------------------------------------------- */

function asDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "12 Aug 2026" */
export function formatDate(value: unknown): string {
  const d = asDate(value);
  if (!d) return "\u2014";
  return d.toLocaleDateString("en-NG", { day: "2-digit", month: "short", year: "numeric" });
}

/** "2:45 PM" */
export function formatTime(value: unknown): string {
  const d = asDate(value);
  if (!d) return "\u2014";
  return d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit", hour12: true });
}

/** "12 Aug 2026, 2:45 PM" */
export function formatDateTime(value: unknown): string {
  const d = asDate(value);
  if (!d) return "\u2014";
  return `${formatDate(d)}, ${formatTime(d)}`;
}

/** Heading for a group of transactions: Today / Yesterday / 12 Aug 2026 */
export function formatDayGroup(value: unknown): string {
  const d = asDate(value);
  if (!d) return "Unknown date";
  const today = new Date();
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(today) - startOfDay(d)) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays > 1 && diffDays < 7) {
    return d.toLocaleDateString("en-NG", { weekday: "long" });
  }
  return d.getFullYear() === today.getFullYear()
    ? d.toLocaleDateString("en-NG", { day: "2-digit", month: "long" })
    : formatDate(d);
}

/** "just now", "5 min ago", "3 h ago", then an absolute date. */
export function formatRelative(value: unknown): string {
  const d = asDate(value);
  if (!d) return "\u2014";
  const secs = Math.floor((Date.now() - d.getTime()) / 1000);
  if (secs < 45) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86_400) return `${Math.floor(secs / 3600)} h ago`;
  if (secs < 604_800) return `${Math.floor(secs / 86_400)} d ago`;
  return formatDate(d);
}

/* -------------------------------------------------------------------------- */
/* Identifiers                                                                */
/* -------------------------------------------------------------------------- */

/** Show only the last four digits of an account/card number. */
export function maskAccount(value: unknown, visible = 4): string {
  const s = String(value ?? "").replace(/\s+/g, "");
  if (!s) return "\u2014";
  if (s.length <= visible) return s;
  return `\u2022\u2022\u2022\u2022 ${s.slice(-visible)}`;
}

/** Group a 16-digit PAN as 4-4-4-4 for display. */
export function formatPan(value: unknown): string {
  const s = String(value ?? "").replace(/\D+/g, "");
  if (!s) return "\u2014";
  return s.replace(/(.{4})/g, "$1 ").trim();
}

/** Nigerian phone numbers as 0801 234 5678. */
export function formatPhone(value: unknown): string {
  const s = String(value ?? "").replace(/[^\d+]/g, "");
  if (!s) return "\u2014";
  const local = s.startsWith("+234") ? `0${s.slice(4)}` : s.startsWith("234") ? `0${s.slice(3)}` : s;
  if (local.length !== 11) return s;
  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}

/** Human-readable initials for avatars. */
export function initials(name: unknown, max = 2): string {
  const parts = String(name ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return "?";
  return parts.slice(0, max).map((p) => p[0]!.toUpperCase()).join("");
}

/** Title-case a machine value such as "bank_transfer" -> "Bank transfer". */
export function humanise(value: unknown): string {
  const s = String(value ?? "").replace(/[_-]+/g, " ").trim();
  if (!s) return "\u2014";
  const lower = s.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}
