export function panGroups(pan: string | null | undefined): string[] | null {
  const compact = String(pan ?? '').replace(/\s+/g, '');
  if (compact.length !== 16) return null;
  return [compact.slice(0, 4), compact.slice(4, 8), compact.slice(8, 12), compact.slice(12, 16)];
}
