/**
 * RFC 4648 base32.
 *
 * Needed because every authenticator app expects a TOTP secret in this encoding,
 * and the `otpauth://` URI format specifies it.
 *
 * NOT the same alphabet as `db/ids.ts`. That one deliberately drops I, L, O and U
 * so a human can read an identifier aloud without ambiguity. This one must match
 * RFC 4648 exactly, because Google Authenticator and every other app decode
 * against the standard alphabet — "improving" it would silently produce secrets
 * that no app can read.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export class Base32Error extends Error {
  override readonly name = "Base32Error";
}

/** Encode bytes as base32. Padding is omitted, which authenticator apps accept. */
export function base32Encode(input: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";

  for (const byte of input) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  // Left-pad the final partial group, per RFC 4648.
  if (bits > 0) {
    output += ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/**
 * Decode base32.
 *
 * Case-insensitive and tolerant of the spaces authenticator apps display secrets
 * with, and of `=` padding. A user typing a secret by hand will include spaces,
 * and rejecting that would be a pointless failure.
 */
export function base32Decode(input: string): Buffer {
  const normalised = input.toUpperCase().replace(/[\s=]/g, "");
  if (normalised.length === 0) {
    throw new Base32Error("Base32 input is empty.");
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const character of normalised) {
    const index = ALPHABET.indexOf(character);
    if (index === -1) {
      throw new Base32Error(`"${character}" is not a valid base32 character.`);
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}
