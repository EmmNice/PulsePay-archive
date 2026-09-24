import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const PUBLIC_REFERENCE_RANDOM_CHARS = 12;

export const PUBLIC_REFERENCE_PREFIX = "PP";

export const PUBLIC_REFERENCE_LENGTH =
  PUBLIC_REFERENCE_PREFIX.length + PUBLIC_REFERENCE_RANDOM_CHARS;

export function generatePublicReference(): string {
  const bytes = randomBytes(PUBLIC_REFERENCE_RANDOM_CHARS);
  let out = PUBLIC_REFERENCE_PREFIX;
  for (let i = 0; i < PUBLIC_REFERENCE_RANDOM_CHARS; i += 1) {
    out += ALPHABET[bytes[i]! & 31];
  }
  return out;
}

export function isPublicReference(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  return new RegExp(
    `^${PUBLIC_REFERENCE_PREFIX}[${ALPHABET}]{${PUBLIC_REFERENCE_RANDOM_CHARS}}$`,
  ).test(value);
}

export function transferProviderReference(transfer: {
  id: number;
  gatewayReference?: string | null;
}): string {
  return transfer.gatewayReference || `PP-XFER-${transfer.id}`;
}
