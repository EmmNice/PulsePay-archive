export function toPsbDateOfBirth(input: string): string {
  const raw = (input ?? "").trim();
  if (!raw) throw new Error("dateOfBirth is required for 9PSB wallet creation");

  const dayFirst = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (dayFirst) {
    const [, day, month, year] = dayFirst;
    assertRealDate(Number(year), Number(month), Number(day), raw);
    return raw;
  }

  const yearFirst = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(raw);
  if (yearFirst) {
    const [, year, month, day] = yearFirst;
    assertRealDate(Number(year), Number(month), Number(day), raw);
    return `${day}/${month}/${year}`;
  }

  throw new Error(
    `dateOfBirth "${raw}" is not a recognised format — expected YYYY-MM-DD, YYYY/MM/DD, or DD/MM/YYYY`,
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

export function normalizeGenderLabel(
  input: string | number | null | undefined,
): "male" | "female" | null {
  try {
    return toPsbGender(input) === 0 ? "male" : "female";
  } catch {
    return null;
  }
}

export function toPsbIdDate(input: string | null | undefined, field = "date"): string {
  const raw = (input ?? "").trim();
  if (!raw) throw new Error(`${field} is required for a 9PSB wallet upgrade`);

  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (dmy) {
    const [, d, m, y] = dmy;
    assertRealDate(Number(y), Number(m), Number(d), raw);
    return `${y}-${m}-${d}`;
  }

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

export function parsePsbUpgradedTier(message: string | null | undefined): 2 | 3 | null {
  const match = /tier\s*([23])(?![0-9])/i.exec(String(message ?? ""));
  if (!match) return null;
  return Number(match[1]) as 2 | 3;
}
