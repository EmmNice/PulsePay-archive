export function toSwervNigerianPhone(input: string): string {
  const digits = String(input ?? "").replace(/\D/g, "");

  let national: string | null = null;
  if (/^0[789]\d{9}$/.test(digits)) national = digits.slice(1);
  else if (/^2340[789]\d{9}$/.test(digits)) national = digits.slice(4);
  else if (/^234[789]\d{9}$/.test(digits)) national = digits.slice(3);
  else if (/^[789]\d{9}$/.test(digits)) national = digits;

  if (!national) {
    throw new Error(
      "phone must be a valid Nigerian mobile number, including its +234 country code where supplied",
    );
  }

  return `+234${national}`;
}
