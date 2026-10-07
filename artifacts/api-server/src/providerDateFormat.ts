export function toProviderDateOfBirth(input: string, field = "dateOfBirth"): string {
  const raw = (input ?? "").trim();
  if (!raw) throw new Error(`${field} is required`);

  const yearFirst = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(raw);
  if (yearFirst) {
    const [, year, month, day] = yearFirst;
    assertRealDate(Number(year), Number(month), Number(day), raw, field);
    return `${year}/${month}/${day}`;
  }

  // Accept a previously stored legacy day-first value, but never send it on the wire.
  const dayFirst = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (dayFirst) {
    const [, day, month, year] = dayFirst;
    assertRealDate(Number(year), Number(month), Number(day), raw, field);
    return `${year}/${month}/${day}`;
  }

  throw new Error(
    `${field} "${raw}" is not a recognised format — expected YYYY-MM-DD, YYYY/MM/DD, or DD/MM/YYYY`,
  );
}

function assertRealDate(y: number, m: number, d: number, raw: string, field: string): void {
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    throw new Error(`${field} "${raw}" is not a valid calendar date`);
  }

  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    throw new Error(`${field} "${raw}" is not a valid calendar date`);
  }
}
