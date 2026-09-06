/**
 * Phone-number handling shared by every SMS provider.
 * ─────────────────────────────────────────────────────────────────────────────
 * Extracted so a second provider cannot get either of these subtly different from the first. Both
 * were previously private to `sms.ts`, which is fine with one courier and a latent divergence with
 * two — and a masking rule that differs between providers means an OTP leaks from whichever one got
 * it wrong.
 */

/**
 * A phone number reduced to what is useful in a log line.
 *
 * Enough to match a log entry against a support ticket the customer is already quoting the number
 * in; not enough to be a list of customer phone numbers for anyone who can read the log stream.
 */
export function maskPhoneForLog(phone: string): string {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length < 6) return "•••";
  return `${digits.slice(0, 3)}•••${digits.slice(-3)}`;
}

/**
 * Nigerian MSISDN in international form without a plus: `234XXXXXXXXXX`.
 *
 * `08031234567` → `2348031234567`, and an already-international number is left alone. Kept
 * byte-identical to the original implementation in `sms.ts`, because a normalisation change would
 * silently alter which handset every OTP goes to.
 */
export function normaliseNigerianMsisdn(phone: string): string {
  let n = String(phone ?? "").replace(/\D/g, "");
  if (n.startsWith("0")) n = "234" + n.slice(1);
  if (!n.startsWith("234")) n = "234" + n;
  return n;
}
