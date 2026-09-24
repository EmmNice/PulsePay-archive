import crypto from "node:crypto";

export function tokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function isExpired(
  expMonth: string | null | undefined,
  expYear: string | null | undefined,
  now = new Date(),
): boolean {
  const m = Number(String(expMonth ?? "").trim());
  const rawY = String(expYear ?? "").trim();
  if (!Number.isInteger(m) || m < 1 || m > 12 || !rawY) return false;

  let y = Number(rawY);
  if (!Number.isInteger(y)) return false;
  if (rawY.length <= 2) y += 2000;
  if (y < 2000 || y > 2100) return false;

  const endOfMonth = new Date(Date.UTC(y, m, 1) - 1);
  return endOfMonth.getTime() < now.getTime();
}
