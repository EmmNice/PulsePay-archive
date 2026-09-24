import { decryptPii, encryptPii, looksLikePiiCiphertext } from "./piiCrypto.js";

export { looksLikePiiCiphertext };

export interface DateOfBirthBearingRow {
  dateOfBirth?: string | null;
  dateOfBirthEncrypted?: string | null;
}

export type DateOfBirthResolution =
  | { status: "resolved"; value: string; at: "encrypted" | "plaintext" }
  | { status: "absent" }
  | { status: "unreadable" }
  | { status: "unknown" };

export function resolveDateOfBirth(
  row: DateOfBirthBearingRow | null | undefined,
): DateOfBirthResolution {
  if (!row) return { status: "unknown" };

  const projectedEncrypted = "dateOfBirthEncrypted" in row;
  const projectedPlaintext = "dateOfBirth" in row;

  if (!projectedEncrypted && !projectedPlaintext) return { status: "unknown" };

  const legacy = typeof row.dateOfBirth === "string" ? row.dateOfBirth : "";
  const ciphertext = typeof row.dateOfBirthEncrypted === "string" ? row.dateOfBirthEncrypted : "";

  if (ciphertext) {
    try {
      const value = decryptPii(ciphertext);
      if (value) return { status: "resolved", value, at: "encrypted" };
    } catch {
      if (legacy && !looksLikePiiCiphertext(legacy)) {
        return { status: "resolved", value: legacy, at: "plaintext" };
      }
      return { status: "unreadable" };
    }
  }

  if (legacy) {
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

export function readDateOfBirth(row: DateOfBirthBearingRow | null | undefined): string | null {
  const resolution = resolveDateOfBirth(row);
  return resolution.status === "resolved" ? resolution.value : null;
}

export function dateOfBirthWritePatch(value: string): {
  dateOfBirthEncrypted: string;
  dateOfBirth: null;
} {
  return { dateOfBirthEncrypted: encryptPii(value), dateOfBirth: null };
}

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
