/**
 * A reply as it should sound: no markdown symbols, and naira amounts read as words a speech engine
 * pronounces correctly ("₦12,500.00" → "12,500 naira"). The server applies the same rule
 * (api-server/src/ai/finSpeech.ts), so a clip sounds the same whichever side prepared it.
 */
export function speakable(text: string): string {
  return String(text ?? "")
    .replace(/[*_`#>|~]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/₦\s?([\d,]+)(?:\.00)?(?:\.(\d{1,2}))?/g, (_m, whole: string, kobo?: string) =>
      kobo && kobo !== "00" ? `${whole} naira ${Number(kobo)} kobo` : `${whole} naira`,
    )
    .replace(/\s+/g, " ")
    .trim();
}
