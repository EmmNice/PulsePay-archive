/**
 * What the app is allowed to show as a meter token.
 *
 * ## Why this exists on the client too
 *
 * The server filters placeholders where the provider's value arrives (`electricityToken.ts`), and
 * that is the fix. This module is not a second opinion on what a token is — it is the last gate in
 * front of the one string on the screen a customer transcribes by hand, and it exists for two
 * sources the server fix does not reach:
 *
 *   1. **Builds already on phones.** A shipped app keeps rendering whatever the field it is handed
 *      contains. The server fix corrects new responses immediately, but this file is what makes the
 *      *installed* app safe once it updates, without depending on a particular server version.
 *   2. **Legacy notes.** Electricity purchases made before `meter_token` was populated carry the
 *      token inside the note text — `… for Meter: 04123456789. Token: 0000-0000-0000` — and the
 *      receipt parser recovers it from there. Those strings are historical and cannot be re-filtered
 *      at the source; they are only ever read here.
 *
 * ## Why all-zero and nothing cleverer
 *
 * The provider answers some vends with a placeholder of all zeros. Typing that into a meter fails
 * with no explanation, so showing it is worse than showing nothing — "no token yet" is at least
 * true and tells the customer to wait for the receipt email.
 *
 * The rule is deliberately ONLY all-zero, matching the server. A real token can contain long runs of
 * zeros, and any smarter heuristic — "too regular", "repeats" — would eventually hide a working
 * token from somebody who had paid for electricity and leave them unable to load it. Hiding a real
 * token is the worse failure of the two, so the test stays narrow.
 */

/** True when a value is present but is a placeholder rather than a usable token. */
export function isPlaceholderMeterToken(raw: string | null | undefined): boolean {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 0) return true;
  return /^0+$/.test(digits);
}

/** Strip a leading `Token:` / `BONUS:` label, whatever the spacing around the colon. */
function stripLabel(segment: string): string {
  return segment.replace(/^\s*(?:bonus\s*token|bonus|token)\s*[:-]?\s*/i, '').trim();
}

/**
 * The token as it should appear on screen, or null when there is nothing worth showing.
 *
 * Handles both shapes the field can hold: the server's normalised `TOKEN | BONUS`, and — for legacy
 * notes and for older server builds — the provider's labelled original,
 * `Token : 1234-5678 | BONUS : 8765-4321`. The labels come off because the value is rendered under a
 * heading that already says what it is; the bonus is kept, because a customer on a bonus tariff has
 * two numbers to type and dropping one would cost them units.
 *
 * A zeroed bonus beside a real token is dropped on its own — surfacing "Bonus: 0000-0000" would be
 * the same untruth in a smaller font.
 */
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
