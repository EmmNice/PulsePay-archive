/**
 * Strip the quoted reply trail from an inbound email.
 *
 * Provider-independent on purpose: quoting is a mail-client convention, not a
 * vendor feature, so every adapter gets the same behaviour and a provider switch
 * cannot change how a thread reads.
 *
 * Why bother: without this, every customer reply appends the entire prior
 * conversation to the ticket, so by the fourth message an agent is scrolling
 * through four copies of the acknowledgement to find one new sentence. Worse, our
 * own emails carry the case reference, so a quoted trail makes reference-matching
 * find a reference in a message the customer never typed one into.
 *
 * Conservative by design. If no recognised marker is found the text is returned
 * whole — losing part of what a customer wrote about their money is far worse than
 * showing an agent some redundant quoting.
 */

/**
 * Markers that begin a quoted trail, most reliable first.
 *
 * These are the forms produced by Gmail, Outlook, Apple Mail, Yahoo and Thunderbird
 * in English locales. A localised client will simply not match, which falls back to
 * returning the full text — the safe direction.
 */
const QUOTE_MARKERS: RegExp[] = [
  // Gmail: "On Mon, 12 Aug 2026 at 14:03, PulsePay Support <...> wrote:"
  /^\s*On\s.{0,200}?\bwrote:\s*$/im,
  // Apple Mail / others: "> On 12 Aug 2026, at 14:03, ... wrote:"
  /^\s*>?\s*On\s.{0,200}?,\s*at\s.{0,80}?\bwrote:\s*$/im,
  // Outlook English
  /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/im,
  /^\s*_{5,}\s*$/m,
  /^\s*From:\s.+$/im,
  /^\s*Sent from my \w+/im,
  // Explicit "reply above this line" instruction, if we ever add one
  /^\s*#{2,}\s*Reply above this line\s*#{2,}\s*$/im,
];

export function stripQuotedReply(raw: string): string {
  const text = String(raw ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return "";

  let cut = text.length;
  for (const marker of QUOTE_MARKERS) {
    const match = marker.exec(text);
    if (match && match.index < cut) cut = match.index;
  }

  let body = text.slice(0, cut);

  // Drop a trailing block of purely quoted (">") lines that no marker introduced,
  // which is what Yahoo and some mobile clients produce.
  const lines = body.split("\n");
  while (lines.length && (lines[lines.length - 1].trim() === "" || /^\s*>/.test(lines[lines.length - 1]))) {
    lines.pop();
  }
  body = lines.join("\n").trim();

  /**
   * If stripping left nothing, the customer's whole message was inside what looked
   * like a quote — most often a one-line reply typed underneath the trail. Return
   * the original: redundant text is recoverable, a blank ticket message is not.
   */
  return body || text.trim();
}
