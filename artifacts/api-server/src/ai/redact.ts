const MIN_SENSITIVE_DIGITS = 10;

export interface RedactionResult {
  text: string;
  redactions: string[];
}

export function redactForModel(input: string): RedactionResult {
  const redactions: string[] = [];
  let text = input;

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

  text = text.replace(/\d(?:[\d\s-]{8,})\d/g, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < MIN_SENSITIVE_DIGITS) return match;
    redactions.push(`${digits.length}-digit-number`);
    return `[redacted ending ${digits.slice(-4)}]`;
  });

  return { text, redactions };
}

export function prepareForModel(text: string): RedactionResult {
  return redactForModel(text);
}
