/**
 * 9PSB WAAS field-format helpers.
 *
 * The WAAS API is strict about formats that differ from what PulsePay stores
 * internally, and getting these wrong fails wallet creation with an opaque
 * error. Centralised here so every call site is consistent and testable.
 *
 * Source: "WALLET AS A SERVICE (Version 3)" §3 WALLET OPENING request table.
 */

/**
 * Convert an internally-stored date of birth to 9PSB's required format.
 *
 * PulsePay stores DOB as ISO `yyyy-MM-dd` (that's what the KYC routes collect
 * and what lands in users.dateOfBirth). 9PSB §3 requires `dd/MM/yyyy`.
 *
 * Passing ISO straight through — which the code did before — means 9PSB reads
 * "1995-04-29" as a malformed date. Accepts either format and always returns
 * dd/MM/yyyy so the function is idempotent.
 *
 * @throws when the input cannot be interpreted as a real calendar date.
 */
export function toPsbDateOfBirth(input: string): string {
  const raw = (input ?? "").trim();
  if (!raw) throw new Error("dateOfBirth is required for 9PSB wallet creation");

  // Already dd/MM/yyyy
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (dmy) {
    assertRealDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]), raw);
    return raw;
  }

  // ISO yyyy-MM-dd (optionally with a time component)
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (iso) {
    const [, y, m, d] = iso;
    assertRealDate(Number(y), Number(m), Number(d), raw);
    return `${d}/${m}/${y}`;
  }

  throw new Error(
    `dateOfBirth "${raw}" is not a recognised format — expected yyyy-MM-dd or dd/MM/yyyy`,
  );
}

function assertRealDate(y: number, m: number, d: number, raw: string): void {
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    throw new Error(`dateOfBirth "${raw}" is not a valid calendar date`);
  }
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    throw new Error(`dateOfBirth "${raw}" is not a valid calendar date`);
  }
}

/**
 * 9PSB gender codes, per §3: **0 = Male, 1 = Female**.
 *
 * This was previously coded as 1 = Male / 2 = Female (and defaulted to 1),
 * which silently registered every male customer as female and sent an
 * out-of-range value for females. There is no safe default, so callers must
 * supply something recognisable.
 *
 * @throws when the value cannot be mapped — never guesses.
 */
export function toPsbGender(input: string | number | null | undefined): 0 | 1 {
  if (input === 0 || input === "0") return 0;
  if (input === 1 || input === "1") return 1;

  const s = String(input ?? "").trim().toLowerCase();
  if (s === "m" || s === "male") return 0;
  if (s === "f" || s === "female") return 1;

  throw new Error(
    `gender "${input}" could not be mapped to a 9PSB gender code (0=Male, 1=Female)`,
  );
}

/**
 * Non-throwing counterpart to {@link toPsbGender}, for normalising a gender
 * before it is *stored*.
 *
 * 9PSB is inconsistent about how it reports gender on the identity endpoints —
 * the Postman collection shows `"Male"` on a BVN record and `"m"` on a NIN
 * record — and a customer-supplied value could be anything. Both funnel through
 * here so exactly one canonical spelling lands in the database, which is what
 * makes a later provisioning retry safe.
 *
 * Returns `null` rather than throwing when the value is absent or unrecognised:
 * this runs while persisting a *successful* identity verification, and an
 * unmappable gender must not discard a verification the customer just passed.
 * The strict conversion happens later, at the provider boundary.
 */
export function normalizeGenderLabel(
  input: string | number | null | undefined,
): "male" | "female" | null {
  try {
    return toPsbGender(input) === 0 ? "male" : "female";
  } catch {
    return null;
  }
}
