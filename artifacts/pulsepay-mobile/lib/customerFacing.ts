const INTERNAL_NOTE_TOKENS = [
  /\s*\((?:admin[-\s]?approved|admin|system|auto(?:mated)?|manual)\)/gi,
];

export function sanitizeCustomerNote(note: string | null | undefined): string {
  let text = String(note ?? '');
  if (!text.trim()) return '';
  for (const pattern of INTERNAL_NOTE_TOKENS) text = text.replace(pattern, '');
  return text
    .replace(/\s{2,}/g, ' ')
    .replace(/^\s*[—-]\s*/, '')
    .trim();
}

export function maskTail(value: string | null | undefined): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D+/g, '');
  if (digits.length <= 4) return raw;
  return `\u2022\u2022\u2022\u2022 ${digits.slice(-4)}`;
}

export function maskAccountsInTransferNote(
  note: string | null | undefined,
  type: string | null | undefined,
): string {
  const text = String(note ?? '');
  if (!text) return '';
  if (!/transfer/i.test(String(type ?? ''))) return text;
  return maskDigitRuns(text);
}

export function maskDigitRuns(text: string): string {
  return String(text ?? '').replace(/\d{7,}/g, (run) => `\u2022\u2022\u2022\u2022 ${run.slice(-4)}`);
}

export function isInternalReference(reference: string | null | undefined): boolean {
  if (!reference) return false;
  return /^(XFER-REFUND-|REFUND-|VAULT-AF-)/.test(reference);
}

export function customerGatewayReference(reference: string | null | undefined): string | null {
  if (!reference || isInternalReference(reference)) return null;
  return reference;
}
