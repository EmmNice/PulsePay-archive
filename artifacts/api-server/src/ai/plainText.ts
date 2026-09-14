/**
 * Markdown out of customer-facing assistant replies.
 *
 * ## Why this is server-side and not a prompt rule
 *
 * The support chat bubble renders plain text. The model was answering in markdown, so a customer
 * asking how to pay for electricity read:
 *
 *   1. **Choose your distribution company** (e.g. EEDC, IKEDC)
 *   2. **Select prepaid or postpaid**
 *
 * asterisks and all. It was reported, and telling the model not to do it — which this change also
 * does — is a request, not a guarantee: the same instruction has to survive every future prompt edit,
 * every model swap, and the model's own inclination to format lists. Stripping the markers after the
 * fact is the part that cannot silently stop working.
 *
 * Deliberately NOT applied to Fin: its client has a renderer that turns these markers into styled
 * text and aligned amount tables, so stripping there would remove formatting a customer can see.
 */

/**
 * The reply as prose a plain-text bubble can show.
 *
 * Structure is preserved — line breaks, numbering, list items — because the customer needs the steps.
 * Only the MARKERS go.
 */
export function toPlainText(reply: string): string {
  return (
    reply
      // Fenced code blocks: keep the code, drop the fence and any language tag.
      .replace(/```[a-zA-Z0-9]*\n?([\s\S]*?)```/g, "$1")
      // Bold and italic, both spellings. Applied longest-first so `**x**` is not read as two `*x*`.
      .replace(/\*\*\*(.+?)\*\*\*/g, "$1")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/___(.+?)___/g, "$1")
      .replace(/__(.+?)__/g, "$1")
      /*
       * Single markers need the surrounding context, or a naira figure written `5 * 200` and a
       * literal asterisk in a meter format would be eaten. Requires a non-space after the opener and
       * a boundary after the closer, the same shape `previewOf` uses for Fin's history preview.
       */
      .replace(/(^|[\s(])\*(?!\s)(.+?)\*(?=$|[\s.,;:!?)])/g, "$1$2")
      .replace(/(^|[\s(])_(?!\s)(.+?)_(?=$|[\s.,;:!?)])/g, "$1$2")
      // Inline code: the customer has no monospace bubble to see it in.
      .replace(/`([^`\n]+)`/g, "$1")
      // Headings: a support reply has no headings, and "### Steps" reads as noise.
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      // Bullets become a character that renders as a bullet everywhere.
      .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
      // Link syntax: keep the words, and the URL only when it is not already in the text.
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label: string, url: string) =>
        label.includes(url) ? label : `${label} (${url})`,
      )
      // Table pipes and separator rows would arrive as punctuation soup.
      .replace(/^\s*\|?[\s:|-]{6,}\|?\s*$/gm, "")
      // Any marker left over from a pattern that did not match — the customer must never see one.
      .replace(/\*/g, "")
      // Collapse the blank lines those removals can leave behind.
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}
