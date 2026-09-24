export const NAIRA = "\u20A6";

export function toAmount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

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

export function formatAmount(value: unknown, kobo = true): string {
  const n = toAmount(value);
  if (n === null) return "\u2014";
  return Math.abs(n).toLocaleString("en-NG", {
    minimumFractionDigits: kobo ? 2 : 0,
    maximumFractionDigits: kobo ? 2 : 0,
  });
}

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

function asDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDate(value: unknown): string {
  const d = asDate(value);
  if (!d) return "\u2014";
  return d.toLocaleDateString("en-NG", { day: "2-digit", month: "short", year: "numeric" });
}

export function formatTime(value: unknown): string {
  const d = asDate(value);
  if (!d) return "\u2014";
  return d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit", hour12: true });
}

export function formatDateTime(value: unknown): string {
  const d = asDate(value);
  if (!d) return "\u2014";
  return `${formatDate(d)}, ${formatTime(d)}`;
}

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

export function maskAccount(value: unknown, visible = 4): string {
  const s = String(value ?? "").replace(/\s+/g, "");
  if (!s) return "\u2014";
  if (s.length <= visible) return s;
  return `\u2022\u2022\u2022\u2022 ${s.slice(-visible)}`;
}

export function formatPan(value: unknown): string {
  const s = String(value ?? "").replace(/\D+/g, "");
  if (!s) return "\u2014";
  return s.replace(/(.{4})/g, "$1 ").trim();
}

export function formatPhone(value: unknown): string {
  const s = String(value ?? "").replace(/[^\d+]/g, "");
  if (!s) return "\u2014";
  const local = s.startsWith("+234") ? `0${s.slice(4)}` : s.startsWith("234") ? `0${s.slice(3)}` : s;
  if (local.length !== 11) return s;
  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}

export function initials(name: unknown, max = 2): string {
  const parts = String(name ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return "?";
  return parts.slice(0, max).map((p) => p[0]!.toUpperCase()).join("");
}

export function humanise(value: unknown): string {
  const s = String(value ?? "").replace(/[_-]+/g, " ").trim();
  if (!s) return "\u2014";
  const lower = s.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}
