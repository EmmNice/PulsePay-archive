export function maskPhoneForLog(phone: string): string {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length < 6) return "•••";
  return `${digits.slice(0, 3)}•••${digits.slice(-3)}`;
}

export function normaliseNigerianMsisdn(phone: string): string {
  let n = String(phone ?? "").replace(/\D/g, "");
  if (n.startsWith("0")) n = "234" + n.slice(1);
  if (!n.startsWith("234")) n = "234" + n;
  return n;
}
