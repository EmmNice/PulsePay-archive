// Pure: no React Native imports, so it is unit-tested directly.

/** `attachment; filename="PulsePay-Statement.pdf"` → `PulsePay-Statement.pdf`, sanitised. */
export function filenameFromDisposition(header: string | null | undefined): string | null {
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(String(header ?? ''));
  if (!match) return null;
  let name = match[1]!.trim();
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep as sent */
  }
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 120);
  return clean || null;
}
