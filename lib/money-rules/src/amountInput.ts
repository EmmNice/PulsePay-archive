/**
 * What a customer can type into an amount field, and what it means.
 *
 * Shared so the same keystrokes give the same amount on every platform.
 */
const MAX_DECIMALS = 2;

/** Digits and a single decimal point, at most two decimals, no leading zeros. */
export function sanitiseAmountInput(raw: string | null | undefined): string {
  const stripped = (raw ?? "").replace(/[^0-9.]/g, "");
  if (!stripped) return "";

  const firstDot = stripped.indexOf(".");
  let intPart = firstDot === -1 ? stripped : stripped.slice(0, firstDot);
  const decPart = firstDot === -1 ? null : stripped.slice(firstDot + 1).replace(/\./g, "");

  intPart = intPart.replace(/^0+(?=\d)/, "");

  if (decPart === null) return intPart;
  return `${intPart}.${decPart.slice(0, MAX_DECIMALS)}`;
}

/** Thousands separators for display. The input must already be sanitised. */
export function groupAmountInput(clean: string | null | undefined): string {
  const value = clean ?? "";
  if (!value) return "";

  const dot = value.indexOf(".");
  const intPart = dot === -1 ? value : value.slice(0, dot);
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  if (dot === -1) return grouped;
  return `${grouped}${value.slice(dot)}`;
}

/** The amount the field holds, or null when it holds nothing payable. Zero is not payable. */
export function parseAmountInput(clean: string | null | undefined): number | null {
  const value = sanitiseAmountInput(clean);
  if (!value || value === ".") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/** `₦1,500.00`, the form an amount is read back to the customer in before they confirm it. */
export function canonicalAmountLabel(clean: string | null | undefined): string | null {
  const n = parseAmountInput(clean);
  if (n === null) return null;
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
