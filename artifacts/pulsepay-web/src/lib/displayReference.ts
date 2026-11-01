/*
 * Same derivation as api-server/src/transactions/displayReference.ts: the short, non-guessable
 * reference the customer sees ("PP" + 12 Crockford base32 characters = the first 60 bits of the
 * row's wallet UUID). Used by the console so staff see the reference the customer is reading out.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function displayReferenceFromUuid(uuid: string | null | undefined): string | null {
  if (typeof uuid !== "string" || !/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(uuid.trim())) {
    return null;
  }
  let n = BigInt(`0x${uuid.trim().replace(/-/g, "").slice(0, 15)}`);
  const mask = BigInt(31);
  const five = BigInt(5);
  let out = "";
  for (let i = 0; i < 12; i += 1) {
    out = ALPHABET[Number(n & mask)] + out;
    n >>= five;
  }
  return `PP${out}`;
}
