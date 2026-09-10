/**
 * The reference a customer sees for a bank transfer.
 *
 * ## What was wrong with `PP-XFER-<id>`
 *
 * It is `bank_transfers.id` — a bare sequence — and it is shown to people:
 *
 *   · `pulsepay-mobile/app/transaction-detail.tsx` renders it with a COPY button;
 *   · `pulsepay-web/src/pages/TransactionDetails.tsx` renders it as "Gateway Ref";
 *   · it is sent to the provider as the transfer `reference`, which is what typically appears on
 *     the RECIPIENT's bank statement — so it reaches people who are not even customers.
 *
 * `PP-XFER-3` therefore tells its holder that this was the third external transfer the platform
 * had ever processed. Two customers comparing references can compute how many transfers happened
 * between two dates; a recipient can do the same across two payments from different senders. For a
 * payments company that is a disclosure of cumulative volume and growth rate, to anyone who
 * receives money.
 *
 * ## What this is NOT
 *
 * It does not replace `PP-XFER-<id>`. That value has three other jobs and is good at all of them:
 *
 *   · the join key between `transactions.gateway_transaction_reference` and `bank_transfers.id`;
 *   · the provider idempotency key, where being STABLE and derivable is the whole point;
 *   · the requery identifier, for the same reason.
 *
 * Rewriting a join key that eight money-path call sites parse with anchored regexes would be a
 * large change with no security benefit — the provider already knows our volume, because they
 * process it. So the internal reference is untouched and this is added ALONGSIDE it, for display.
 * One value per job.
 *
 * ## The shape, and why
 *
 * `PP` + 12 characters of Crockford-style base32 drawn from `crypto.randomBytes`.
 *
 *   · **60 bits of entropy.** Collision probability stays negligible far beyond any plausible
 *     transfer volume, and `public_reference` is UNIQUE in the database so a collision is a failed
 *     insert rather than two transfers sharing an identity.
 *   · **No ambiguous characters.** `I`, `L`, `O` and `U` are excluded: this gets read down a phone
 *     line to support and typed back in, and `PP0OI1L` is unreadable. `U` is dropped as well
 *     because excluding it is what stops the alphabet spelling anything unfortunate.
 *   · **Uppercase and un-hyphenated.** Short enough to read aloud in one breath, and it survives
 *     a copy-paste without a hyphen being eaten by a line break.
 *
 * `crypto.randomBytes`, not `Math.random`: this is an identifier a customer quotes as proof of a
 * payment, so it must not be guessable from another one.
 */
import { randomBytes } from "node:crypto";

/**
 * Crockford base32 minus the four ambiguous letters.
 *
 * 32 symbols exactly, so each character carries 5 bits with no modulo bias — drawing from a
 * non-power-of-two alphabet with `% alphabet.length` would skew the distribution toward the early
 * characters, which is the classic way a "random" identifier becomes partially predictable.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** How many random characters follow the prefix. 12 × 5 bits = 60 bits. */
export const PUBLIC_REFERENCE_RANDOM_CHARS = 12;

/** The human-facing prefix, so a reference is recognisable as PulsePay's when quoted. */
export const PUBLIC_REFERENCE_PREFIX = "PP";

/**
 * The full length of a generated reference, exported so a database CHECK and a test can agree
 * with the generator rather than each restating a number.
 */
export const PUBLIC_REFERENCE_LENGTH =
  PUBLIC_REFERENCE_PREFIX.length + PUBLIC_REFERENCE_RANDOM_CHARS;

/**
 * Generate a customer-facing transfer reference.
 *
 * Reads 5 bits per character from a single `randomBytes` draw. Masking with `& 31` is exact
 * because the alphabet is 32 symbols, so every symbol is equally likely.
 */
export function generatePublicReference(): string {
  /*
   * One byte per character rather than bit-packing. It wastes three bits per byte and it is
   * obviously correct at a glance, which is the better trade for 12 characters — a bit-packing
   * loop here would be the kind of clever code that hides an off-by-one in an identifier nobody
   * can later verify.
   */
  const bytes = randomBytes(PUBLIC_REFERENCE_RANDOM_CHARS);
  let out = PUBLIC_REFERENCE_PREFIX;
  for (let i = 0; i < PUBLIC_REFERENCE_RANDOM_CHARS; i += 1) {
    out += ALPHABET[bytes[i]! & 31];
  }
  return out;
}

/**
 * Does this string look like a generated public reference?
 *
 * Used by the database CHECK's mirror in tests and by the backfill, so "valid" has one definition.
 * Anchored, because a substring match would accept a reference with anything appended.
 */
export function isPublicReference(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  return new RegExp(
    `^${PUBLIC_REFERENCE_PREFIX}[${ALPHABET}]{${PUBLIC_REFERENCE_RANDOM_CHARS}}$`,
  ).test(value);
}
