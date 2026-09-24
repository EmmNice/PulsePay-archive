const INTERNAL_NOTE_TOKENS = [
  /\s*\((?:admin[-\s]?approved|admin|system|auto(?:mated)?|manual)\)/gi,
];

export function sanitizeCustomerNote(note: string | null | undefined): string {
  let text = String(note ?? "");
  if (!text.trim()) return "";
  for (const pattern of INTERNAL_NOTE_TOKENS) text = text.replace(pattern, "");
  return text
    .replace(/\s{2,}/g, " ")
    .replace(/^\s*[—-]\s*/, "")
    .trim();
}

export function isInternalReference(reference: string | null | undefined): boolean {
  if (!reference) return false;
  return /^(XFER-REFUND-|REFUND-|VAULT-AF-)/.test(reference);
}
