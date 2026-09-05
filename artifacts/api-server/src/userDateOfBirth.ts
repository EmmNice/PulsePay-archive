/**
 * The one place `users.date_of_birth` is read and written.
 *
 * WHY THIS MODULE EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * A date of birth is identity data. `users.bvn_encrypted` and `users.nin_encrypted`
 * were AES-256-GCM encrypted; `users.date_of_birth` sat beside them in the clear,
 * so a database dump that protected the BVN still handed over the date of birth —
 * which is both half of a BVN match attempt and one of the standard knowledge-based
 * answers used to take over a bank account over the phone.
 *
 * Encrypting it is easy. Encrypting it WITHOUT silently breaking wallet
 * provisioning is the actual problem this module solves, and it is not theoretical.
 * Twice already in this codebase an identity field read as absent and took the happy
 * path out with it:
 *
 *   - `users.gender` had no column at all, so `provisionPsbWallet()` read
 *     `user.gender` as `undefined` on every call, `toPsbGender()` threw, and the
 *     caller swallowed the error and told the customer their account was "being
 *     created". No customer could be issued an account number.
 *   - `buildOnboardingStatus()` carries a comment recording that treating an ABSENT
 *     PROPERTY as a missing value sent every customer to onboarding, because some
 *     callers select narrowly. Four tests caught it.
 *
 * Splitting the value across two columns reintroduces exactly that shape: any
 * `db.select({ dateOfBirth: users.dateOfBirth })` that forgets the new column reads
 * as "no date of birth on file". So the resolver below refuses to collapse the
 * cases. It distinguishes
 *
 *   resolved   — we have a date
 *   absent     — the columns were read and the customer genuinely has no date
 *   unreadable — ciphertext is present but did not decrypt (a rotated key)
 *   unknown    — neither column was projected, so the caller CANNOT tell
 *
 * `unknown` and `unreadable` are the two that would otherwise masquerade as
 * `absent`. Sites where a blank date of birth has consequences — provisioning, card
 * KYC sync, the onboarding status the dashboard is driven by — switch on the status
 * and report the last two to security telemetry. And
 * `date-of-birth-encryption.test.ts` fails the build if a projection reads the
 * plaintext column without the encrypted one, so the narrow-select mistake cannot
 * reach production in the first place.
 *
 * NO TELEMETRY IMPORT HERE, DELIBERATELY
 * ─────────────────────────────────────────────────────────────────────────────
 * This module imports only `./piiCrypto`, which imports only `node:crypto`. That is
 * what lets `safeUser.ts` — the response sanitiser, kept import-free so its guard
 * test can read it without a database — resolve a date of birth on the way out.
 * Pulling in `logSecurityEvent` would pull in `./db`, and constructing the
 * connection pool at import time would make the sanitiser require DATABASE_URL.
 * Callers that can log, do; this module stays pure and returns the facts.
 */
import { decryptPii, encryptPii, looksLikePiiCiphertext } from "./piiCrypto.js";

export { looksLikePiiCiphertext };

/**
 * Any row shape a caller might have.
 *
 * Both properties are optional on purpose — an optional property is how a narrow
 * `db.select()` projection is represented in the type system, and making either one
 * required would only push callers into `as any` (which is how several of the
 * existing `(user as any).dateOfBirth` reads came about) rather than making them
 * project the column.
 */
export interface DateOfBirthBearingRow {
  dateOfBirth?: string | null;
  dateOfBirthEncrypted?: string | null;
}

export type DateOfBirthResolution =
  /** A usable date of birth. `at` records which column served it. */
  | { status: "resolved"; value: string; at: "encrypted" | "plaintext" }
  /** The columns were present in the projection and both were empty. */
  | { status: "absent" }
  /** Ciphertext was present and did not decrypt — almost always a rotated key. */
  | { status: "unreadable" }
  /** Neither column was projected. The caller cannot distinguish this from absent. */
  | { status: "unknown" };

/**
 * Resolve a date of birth from a row, reporting HOW it was resolved.
 *
 * Prefers the encrypted column and falls back to the legacy plaintext one, which is
 * what lets this ship before the backfill has finished and lets the backfill be
 * re-runnable rather than a flag day.
 */
export function resolveDateOfBirth(
  row: DateOfBirthBearingRow | null | undefined,
): DateOfBirthResolution {
  if (!row) return { status: "unknown" };

  const projectedEncrypted = "dateOfBirthEncrypted" in row;
  const projectedPlaintext = "dateOfBirth" in row;

  /*
   * Neither column was projected. Reporting `absent` here is the outage: the caller
   * would tell a fully-onboarded customer to go and add the date of birth they
   * already gave, and the provisioning path would refuse to open their account.
   */
  if (!projectedEncrypted && !projectedPlaintext) return { status: "unknown" };

  const legacy = typeof row.dateOfBirth === "string" ? row.dateOfBirth : "";
  const ciphertext = typeof row.dateOfBirthEncrypted === "string" ? row.dateOfBirthEncrypted : "";

  if (ciphertext) {
    try {
      const value = decryptPii(ciphertext);
      if (value) return { status: "resolved", value, at: "encrypted" };
    } catch {
      /*
       * Fall through to the plaintext column rather than failing immediately: a row
       * caught mid-migration can legitimately hold both, and a readable legacy value
       * is strictly better than none. With no usable plaintext this is reported as
       * `unreadable` — never as `absent`, because the data is intact and comes back
       * the moment the right key is restored.
       */
      if (legacy && !looksLikePiiCiphertext(legacy)) {
        return { status: "resolved", value: legacy, at: "plaintext" };
      }
      return { status: "unreadable" };
    }
  }

  if (legacy) {
    /*
     * Defensive: ciphertext sitting in the PLAINTEXT column means something wrote
     * through the wrong one. Decrypt it rather than handing a provider a hex blob
     * as if it were a date of birth.
     */
    if (looksLikePiiCiphertext(legacy)) {
      try {
        return { status: "resolved", value: decryptPii(legacy), at: "encrypted" };
      } catch {
        return { status: "unreadable" };
      }
    }
    return { status: "resolved", value: legacy, at: "plaintext" };
  }

  return { status: "absent" };
}

/**
 * The plain date of birth, or null.
 *
 * The convenience form for call sites that only need the value. Callers for which a
 * blank date of birth has a consequence should use `resolveDateOfBirth` and switch
 * on `status`, so that a rotated key and a genuinely missing date are not reported
 * to the customer or the operator as the same thing.
 */
export function readDateOfBirth(row: DateOfBirthBearingRow | null | undefined): string | null {
  const resolution = resolveDateOfBirth(row);
  return resolution.status === "resolved" ? resolution.value : null;
}

/**
 * The columns to write when storing a date of birth.
 *
 * Returns BOTH columns: the ciphertext, and an explicit `dateOfBirth: null` that
 * clears any legacy plaintext on the same row. Writing only the encrypted column
 * would leave the plaintext behind for every customer who already had one and then
 * updated it — the rows most likely to be looked at, still in the clear.
 *
 * `encryptPii` throws when `KYC_ENCRYPTION_KEY` is absent or malformed, and that is
 * left to propagate. The alternative is falling back to the plaintext column, which
 * is the behaviour this change exists to remove. In production the key is proven at
 * boot by `startup-validation.ts` and again by the card PCI migration, which refuses
 * to serve without it.
 */
export function dateOfBirthWritePatch(value: string): {
  dateOfBirthEncrypted: string;
  dateOfBirth: null;
} {
  return { dateOfBirthEncrypted: encryptPii(value), dateOfBirth: null };
}

/**
 * Human-readable reason a resolution produced no date, for a log line or an
 * operator-facing diagnostic. Returns null when a date WAS resolved.
 *
 * Centralised so that the several sites which report this problem describe it the
 * same way — the difference between "restore the key" and "ask the customer" is the
 * whole point of separating the statuses, and it is lost if each site invents its
 * own wording.
 */
export function describeDateOfBirthProblem(
  resolution: DateOfBirthResolution,
  where: string,
): string | null {
  switch (resolution.status) {
    case "resolved":
      return null;
    case "absent":
      return `No date of birth is on file (read at ${where}).`;
    case "unreadable":
      return (
        `date_of_birth_encrypted could not be decrypted at ${where}. This almost always means ` +
        `KYC_ENCRYPTION_KEY changed since the value was written — the date of birth is NOT lost ` +
        `and returns as soon as the correct key is restored.`
      );
    case "unknown":
      return (
        `A date of birth was read at ${where} from a row that projected neither ` +
        `date_of_birth_encrypted nor date_of_birth, so it reads as missing. This will route the ` +
        `customer back into onboarding and refuse to open their wallet. Add dateOfBirthEncrypted ` +
        `to the select.`
      );
  }
}
