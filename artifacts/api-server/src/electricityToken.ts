/**
 * Reading a prepaid electricity token out of what the provider actually sends.
 *
 * ## What they send
 *
 * Not a bare token. The observed value is a labelled, pipe-joined string carrying two of them:
 *
 *     Token : 0000-0000-0000-0000-0000 | BONUS : 0000-0000-0000-0000-0000
 *
 * That was being stored verbatim and printed verbatim, inside a receipt block already headed "Your
 * meter token" — so the customer read "Your meter token / Token : … | BONUS : …", with the label
 * repeated, a pipe in the middle, and a second number nobody explained. On a receipt for a real
 * payment it reads like debug output, which is exactly the complaint.
 *
 * ## And sometimes it is not a token at all
 *
 * All zeros. That is a placeholder, and printing it is worse than printing nothing: the one thing a
 * customer does with this string is type it into a meter, and a screen full of zeros will fail there
 * with no explanation. A receipt that says "we do not have your token yet" is honest and actionable;
 * one that shows zeros as if they were real is neither.
 *
 * Which is why `isPlaceholderToken` exists and why nothing stores a value it rejects — a token that
 * cannot load units is not evidence of anything and should not be kept as though it were.
 *
 * Pure, so the parsing is tested without a provider, a database or an email renderer.
 */

/** What the provider's string actually contained. */
export interface MeterTokenParts {
  /** The token to type into the meter, separators as issued. Null when there is nothing usable. */
  token: string | null;
  /** A second token some tariffs issue alongside the first. Null when absent. */
  bonus: string | null;
  /** True when a value was present but is a placeholder rather than a real token. */
  placeholder: boolean;
}

/**
 * Is this a placeholder rather than a token?
 *
 * Judged on the digits alone, so `0000-0000-0000` and `0000 0000 0000` and `00000000000` are all
 * caught. A token with no digits at all is equally unusable and is treated the same way.
 *
 * Deliberately narrow: ONLY all-zero. A real token can legitimately contain runs of zeros, and a
 * cleverer heuristic — "looks too regular", "repeats" — would eventually discard somebody's working
 * token and leave them unable to load electricity they had paid for.
 */
export function isPlaceholderToken(raw: string | null | undefined): boolean {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 0) return true;
  return /^0+$/.test(digits);
}

/** Strip a leading `Token:` / `BONUS:` label, whatever the spacing around the colon. */
function stripLabel(segment: string): string {
  return segment.replace(/^\s*(?:bonus\s*token|bonus|token)\s*[:\-]?\s*/i, "").trim();
}

/**
 * Split the provider's string into the token and any bonus token.
 *
 * The pipe is the provider's separator. When there is no pipe the whole value is the token, which is
 * the shape a different provider — or a future version of this one — would send.
 */
export function parseMeterToken(raw: string | null | undefined): MeterTokenParts {
  const value = String(raw ?? "").trim();
  if (!value) return { token: null, bonus: null, placeholder: false };

  const segments = value
    .split("|")
    .map((s) => stripLabel(s))
    .filter(Boolean);

  const [first, second] = segments;
  const token = first ?? null;
  /*
   * A bonus is only reported when it is a real token in its own right. The observed placeholder
   * carries a zeroed bonus beside a zeroed token, and surfacing "Bonus: 0000-0000" while suppressing
   * the token itself would be the same lie in a smaller font.
   */
  const bonus = second && !isPlaceholderToken(second) ? second : null;

  if (!token || isPlaceholderToken(token)) {
    return { token: null, bonus: null, placeholder: true };
  }
  return { token, bonus, placeholder: false };
}

/**
 * The value worth persisting, or null.
 *
 * Null for a placeholder, so the column stays empty and every surface that reads it — the receipt
 * email, the in-app receipt, the admin trace — is spared having to recognise a fake token
 * individually. One decision, made where the value arrives.
 *
 * The bonus is kept alongside the token when there is one, in the provider's own pipe-joined shape,
 * because the column is documented as holding the provider's value verbatim and a customer with a
 * bonus tariff needs both numbers.
 */
export function meterTokenToStore(raw: string | null | undefined): string | null {
  const parts = parseMeterToken(raw);
  if (!parts.token) return null;
  return parts.bonus ? `${parts.token} | ${parts.bonus}` : parts.token;
}
