export interface MeterTokenParts {
  token: string | null;
  bonus: string | null;
  placeholder: boolean;
}

export function isPlaceholderToken(raw: string | null | undefined): boolean {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 0) return true;
  return /^0+$/.test(digits);
}

function stripLabel(segment: string): string {
  return segment.replace(/^\s*(?:bonus\s*token|bonus|token)\s*[:\-]?\s*/i, "").trim();
}

export function parseMeterToken(raw: string | null | undefined): MeterTokenParts {
  const value = String(raw ?? "").trim();
  if (!value) return { token: null, bonus: null, placeholder: false };

  const segments = value
    .split("|")
    .map((s) => stripLabel(s))
    .filter(Boolean);

  const [first, second] = segments;
  const token = first ?? null;
  const bonus = second && !isPlaceholderToken(second) ? second : null;

  if (!token || isPlaceholderToken(token)) {
    return { token: null, bonus: null, placeholder: true };
  }
  return { token, bonus, placeholder: false };
}

export function meterTokenToStore(raw: string | null | undefined): string | null {
  const parts = parseMeterToken(raw);
  if (!parts.token) return null;
  return parts.bonus ? `${parts.token} | ${parts.bonus}` : parts.token;
}
