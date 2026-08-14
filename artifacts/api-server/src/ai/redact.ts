/**
 * Last line of defence before text reaches a model provider.
 *
 * The prompt builders are structured and only ever assemble named, non-sensitive
 * fields — that is the actual control. This exists because two of those fields
 * are free text the customer controls (transaction notes and their own chat
 * message), and a customer who types their card number into a note must not have
 * it forwarded to a third-party model and stored in its logs. It also means a
 * future prompt change cannot quietly start leaking a number.
 *
 * Applied to every outbound request in AIService, not per call site, so there is
 * one place to audit.
 */

/** Digit runs this long or longer are treated as an account-like identifier. */
const MIN_SENSITIVE_DIGITS = 10;

export interface RedactionResult {
  text: string;
  /** What was removed, for server-side logging. Never the values themselves. */
  redactions: string[];
}

/**
 * Redact card numbers, account numbers, BVNs, NINs and credential-looking
 * strings from text bound for a model.
 *
 * Short numbers survive untouched — amounts, dates, percentages and last-four
 * digits are exactly what Fin needs to reason about, and a redactor that eats
 * them would make the feature useless.
 */
export function redactForModel(input: string): RedactionResult {
  const redactions: string[] = [];
  let text = input;

  // Bearer tokens and key/secret assignments.
  text = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, () => {
    redactions.push("auth-token");
    return "[redacted]";
  });
  text = text.replace(
    /("?\b(?:api[_-]?key|secret|password|passcode|pin|token|cvv|cvc)"?\s*[:=]\s*)"?([^",\s}]{3,})"?/gi,
    (_m, prefix: string) => {
      redactions.push("credential");
      return `${prefix}[redacted]`;
    },
  );

  // Long digit runs, including spaced or hyphenated card numbers.
  text = text.replace(/\d(?:[\d\s-]{8,})\d/g, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < MIN_SENSITIVE_DIGITS) return match;
    redactions.push(`${digits.length}-digit-number`);
    // Keep the last four: it is how customers recognise their own card or
    // account, and four digits identify nothing on their own.
    return `[redacted ending ${digits.slice(-4)}]`;
  });

  return { text, redactions };
}

/**
 * Assert that a prompt carries no obvious secret before it leaves the process.
 *
 * Returns the redacted text and the categories removed so the caller can log
 * that redaction happened — a redaction firing is a signal that something
 * upstream is putting sensitive data where it should not be.
 */
export function prepareForModel(text: string): RedactionResult {
  return redactForModel(text);
}
