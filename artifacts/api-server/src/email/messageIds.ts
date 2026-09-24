export function parseMessageIdList(raw: string | null | undefined): string[] {
  const value = String(raw ?? "").trim();
  if (!value) return [];
  const matches = value.match(/<[^>]+>/g);
  if (matches) return matches.map((m) => m.trim());
  return value.split(/[\s,]+/).filter(Boolean);
}
