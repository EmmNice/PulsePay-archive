export function isPlaceholderMeterToken(raw: string | null | undefined): boolean {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 0) return true;
  return /^0+$/.test(digits);
}

function stripLabel(segment: string): string {
  return segment.replace(/^\s*(?:bonus\s*token|bonus|token)\s*[:-]?\s*/i, '').trim();
}

export function displayableMeterToken(raw: string | null | undefined): string | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;

  const segments = value
    .split('|')
    .map((s) => stripLabel(s))
    .filter(Boolean);

  const [first, second] = segments;
  if (!first || isPlaceholderMeterToken(first)) return null;

  const bonus = second && !isPlaceholderMeterToken(second) ? second : null;
  return bonus ? `${first} | ${bonus}` : first;
}
