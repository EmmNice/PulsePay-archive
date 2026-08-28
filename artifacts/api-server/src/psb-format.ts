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


/**
 * Normalise an identity-document date for `wallet_upgrade` (§6a).
 *
 * ## Why this exists
 *
 * `idIssueDate` and `idExpiryDate` were the only dates in the whole 9PSB
 * integration that reached the provider unvalidated and unconverted — passed
 * straight from `documents.idIssueDate` through `PsbAdapter` to the wire. Its
 * sibling `dateOfBirth` has `toPsbDateOfBirth` precisely because sending 9PSB a
 * date in the wrong shape fails with an opaque error, and there was no reason for
 * these two to be treated differently. A customer typing `12/2020`, or a client
 * sending an empty string, would have been forwarded verbatim.
 *
 * ## About the format
 *
 * 9PSB's own Postman collection types these two fields as `<dateTime>`, while
 * every date it documents with an explicit format uses one of two conventions:
 * `open_wallet.dateOfBirth` is `dd/MM/yyyy` (§3), and the corporate endpoints
 * (`companyRegDate`, `directors[].dateOfBirth`, `accountSignatories[].dateOfBirth`)
 * are `yyyy-MM-dd`. The collection gives no example value for the upgrade dates,
 * so the exact wire format is genuinely unconfirmed.
 *
 * `yyyy-MM-dd` is emitted because it is what both clients already send and what
 * the provider documents for every other ISO-style date — so this is not a
 * behaviour change, it is the missing validation plus ONE place to change if a
 * sandbox run proves otherwise. Do not scatter this conversion at call sites.
 *
 * @throws when the input is absent or is not a real calendar date.
 */
export function toPsbIdDate(input: string | null | undefined, field = "date"): string {
  const raw = (input ?? "").trim();
  if (!raw) throw new Error(`${field} is required for a 9PSB wallet upgrade`);

  // dd/MM/yyyy — accepted on the way in, since that is what §3 uses elsewhere.
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (dmy) {
    const [, d, m, y] = dmy;
    assertRealDate(Number(y), Number(m), Number(d), raw);
    return `${y}-${m}-${d}`;
  }

  // yyyy-MM-dd, optionally carrying a time component we discard.
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (iso) {
    const [, y, m, d] = iso;
    assertRealDate(Number(y), Number(m), Number(d), raw);
    return `${y}-${m}-${d}`;
  }

  throw new Error(
    `${field} "${raw}" is not a recognised format — expected yyyy-MM-dd or dd/MM/yyyy`,
  );
}


/**
 * The tier 9PSB report in an approved upgrade notification.
 *
 * ## Why this has to be parsed out of prose
 *
 * 9PSB's confirmed §9b approval body carries the granted tier in the message text,
 * not in a field of its own:
 *
 *   { "accountNumber": "1100068645",
 *     "status": "Completed",
 *     "message": "Account upgraded to tierX" }
 *
 * `applyAccountUpgrade` previously hardcoded a grant of Tier 2, on the reasoning that
 * `wallet_upgrade` is the NIN-backed upgrade. That is true of Tier 2 requests, but the
 * same endpoint takes `tier: "3"` — 9PSB's own sample payload sends `"tier": "3"` with
 * `proofOfAddressVerification`. An approved Tier 3 upgrade would therefore have been
 * recorded as Tier 2, silently capping a customer who had completed the harder review.
 *
 * ## Why the character class is the validation
 *
 * Only `2` and `3` can match. A message reading "tier9", or a corrupted "tier 27",
 * yields no match rather than an out-of-range tier, so there is no separate clamp to
 * keep in step with `TIER_LIMITS`. Their literal placeholder "tierX" also yields no
 * match, which is correct — it is not a real tier.
 *
 * Returns null when nothing usable is present, leaving the caller to apply its own
 * documented default rather than guessing here.
 */
export function parsePsbUpgradedTier(message: string | null | undefined): 2 | 3 | null {
  const match = /tier\s*([23])(?![0-9])/i.exec(String(message ?? ""));
  if (!match) return null;
  return Number(match[1]) as 2 | 3;
}
