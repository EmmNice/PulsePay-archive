/**
 * Render an email's HTML as readable plain text.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The defect this fixes
 *
 * `OutboundEmail.text` has existed for as long as the port has, and **no caller in the codebase has
 * ever set it.** Not one of the 46 templates, not the broadcaster, not the campaign pipeline. The
 * consequence differs per provider and is worse than it looks:
 *
 *   • **Resend** derives its own text part, so the customer gets something.
 *   • **SES** builds a `multipart/alternative` and falls back to `stripHtml(html)` in
 *     `SesProvider.ts` — a deliberately crude tag-stripper whose only break points are `<style>`,
 *     `<br>`, `</p>`, `</div>`, `</tr>` and `</h1-6>`. **It has no case for `</td>`.** Every
 *     PulsePay receipt is a `<table>` of label/value cells, so the text alternative of a transfer
 *     receipt reads:
 *
 *         RecipientFATAI GANIURecipient bankGuaranty Trust BankAccount number••••1303
 *
 *     Its own docblock says "Every caller in PulsePay that cares about the text part supplies one" —
 *     which was true of no caller at all.
 *
 * That matters beyond tidiness. The plain-text part is what a screen reader may be handed, what a
 * smartwatch shows, what corporate mail gateways that strip HTML deliver, and what spam filters read
 * when scoring a message with no text alternative.
 *
 * ## Why a renderer here rather than a `text:` string in every template
 *
 * Two reasons, and the second is the one that decided it.
 *
 * 1. **Leverage.** One renderer fixes 46 templates, both bulk systems, and every future template.
 *    46 hand-written text bodies is 46 more things to keep in step with their HTML.
 * 2. **Divergence is a correctness bug, not a cosmetic one.** If the HTML says ₦1,050 and a
 *    hand-maintained text part says ₦1,000, the customer has been sent two different amounts in one
 *    message and PulsePay cannot say which it told them. Deriving the text from the HTML makes them
 *    the same statement by construction.
 *
 * The cost is that the text version's structure follows the markup's. That is acceptable because the
 * markup is a small, known set of components — and `email-design-system.test.ts` asserts the output
 * for each of them.
 *
 * ## Where it is applied
 *
 * In `sendEmail`, when `text` is absent — see the note there. One place, so no send path can miss it.
 */

/** Block-level tags that should each start a new line. */
const BLOCK_TAGS =
  "address|article|aside|blockquote|div|dl|dd|dt|fieldset|figcaption|figure|footer|form|h1|h2|h3|h4|h5|h6|header|hr|li|main|nav|ol|p|pre|section|table|tfoot|ul";

/**
 * Named and numeric HTML entities back to characters.
 *
 * `&#8204;` (zero-width non-joiner) and `&nbsp;` are listed first because the preheader is built
 * from sixty repetitions of exactly that pair. The preheader element is removed before this runs,
 * but a stray pair anywhere else would otherwise show up as literal `&#8204;` in the text part.
 */
function decodeEntities(value: string): string {
  return value
    .replace(/&#8204;/g, "")
    .replace(/&zwnj;/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&middot;/g, "\u00b7")
    .replace(/&ndash;/g, "\u2013")
    .replace(/&mdash;/g, "\u2014")
    .replace(/&bull;/g, "\u2022")
    .replace(/&hellip;/g, "\u2026")
    /*
     * `&copy;` and the two curly quote pairs. Found by RENDERING the plain-text part and reading it
     * rather than by any assertion: the footer's copyright line came out as the literal text
     * "&copy; 2026 PulsePay", because this map had no entry for it and the fallthrough leaves an
     * unknown entity alone. `&rsquo;` was already in three templates with the same problem —
     * "Didn&rsquo;t authorise this?" in the debit alert is the one a customer is most likely to read.
     *
     * The map is meant to be complete for the entities the templates actually emit; anything missing
     * is silently wrong only in the plain-text half, which is the half nobody looks at.
     */
    .replace(/&copy;/g, "\u00a9")
    .replace(/&rsquo;/g, "\u2019")
    .replace(/&lsquo;/g, "\u2018")
    .replace(/&ldquo;/g, "\u201c")
    .replace(/&rdquo;/g, "\u201d")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeCodePoint(parseInt(dec, 10)))
    // LAST, so an escaped "&amp;lt;" does not become a "<" that looks like markup.
    .replace(/&amp;/g, "&");
}

/** Guards `String.fromCodePoint` against a malformed entity, which would otherwise throw. */
function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/**
 * Strip tags from one table cell and flatten it to a single line.
 *
 * Only used for the cells of a MULTI-cell row — a label and its value — where a single line is
 * exactly what is wanted. A single-cell row is a layout container, not a label/value pair, and
 * flattening one would collapse the whole message into one line; `flattenRows` handles that case by
 * leaving the body alone for the later passes.
 */
function inlineCellText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Collapse table rows into lines, innermost first.
 *
 * The loop matters. Several components nest a table inside a row — the button is a table in a cell
 * of a table, and `codePanel` is the same shape — so a single non-greedy `<tr>…</tr>` pass would
 * match an outer opening tag against an inner closing tag and interleave the text. Repeatedly
 * rewriting only the rows that contain no further `<tr` processes the structure bottom-up, which is
 * both correct and terminating: every pass removes at least one `<tr`.
 *
 * A two-cell row becomes `Label: Value`, which is what the label/value components produce and what a
 * receipt needs to stay readable. A one-cell row is just its text. Three or more cells — only the
 * statement table does this — are joined with a middot so columns stay distinguishable.
 */
function flattenRows(html: string): string {
  let out = html;
  // Bounded rather than `while (true)`: a pathological input cannot spin here.
  for (let pass = 0; pass < 40; pass++) {
    const before = out;
    out = out.replace(/<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi, (_m, body: string) => {
      const raw = [...String(body).matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => m[1] ?? "");
      const cells = raw.map(inlineCellText).filter((c) => c.length > 0);
      if (cells.length === 0) return "\n";
      /*
       * A ONE-CELL row is a layout container — the shell's content band, a button's wrapper, the
       * amount panel. Its body is returned UNFLATTENED, tags and all, so the later block-element and
       * tag-stripping passes give it line breaks.
       *
       * Flattening it instead was a real bug: the outer `<td>` of every message contains the whole
       * body, so collapsing its whitespace turned the entire email into one unbroken line — the
       * receipt read "PulsePay Hi Adaeze, Bank transfer sent Amount sent ₦100.00 Recipient: …" with no
       * structure at all. Innermost-first flattening had already produced the right line breaks, and
       * the outer pass was undoing them.
       */
      if (raw.length === 1) return `\n${raw[0]}\n`;
      if (cells.length === 1) return `\n${cells[0]}\n`;
      if (cells.length === 2) return `\n${cells[0]}: ${cells[1]}\n`;
      return `\n${cells.join(" \u00b7 ")}\n`;
    });
    if (out === before) break;
  }
  return out;
}

/**
 * The HTML an email was rendered as, turned into the text alternative for the same email.
 *
 * Deterministic and side-effect free, so it can be asserted on directly in tests.
 */
export function htmlToPlainText(html: string): string {
  let text = String(html ?? "");

  /*
   * Order is load-bearing from here down.
   *
   * The hidden preheader goes FIRST, before comments or tags are touched. It is a real `<div>` whose
   * content is the inbox preview line plus sixty zero-width fillers; leaving it in would open every
   * plain-text email with a duplicate of its own subject followed by a wall of spaces. Matched on
   * `display:none` in the style attribute, which is how it is built and the only such element in the
   * system.
   */
  text = text.replace(/<div[^>]*display:none[^>]*>[\s\S]*?<\/div>/gi, "");

  // Outlook conditionals wrap a whole table; their contents are a duplicate of the fluid one.
  text = text.replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, "");
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  // Head, style and script carry no reading matter.
  text = text.replace(/<head\b[\s\S]*?<\/head>/gi, "");
  text = text.replace(/<style\b[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<script\b[\s\S]*?<\/script>/gi, "");

  /*
   * Links become `label (target)`.
   *
   * The parenthesised target is not optional. The password-reset and admin-invitation emails exist
   * ONLY to deliver a link; a text alternative that renders the label and drops the URL is a
   * password reset the customer cannot complete. `mailto:` is unwrapped to the bare address, because
   * "support@pulsepay.com.ng (mailto:support@pulsepay.com.ng)" is noise.
   */
  text = text.replace(
    /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, label: string) => {
      const shown = inlineCellText(label);
      const target = String(href).trim();
      if (!target || target.startsWith("#")) return shown;
      const bare = target.replace(/^mailto:/i, "");
      if (shown.toLowerCase() === bare.toLowerCase()) return shown;
      if (/^mailto:/i.test(target)) return `${shown} (${bare})`;
      return `${shown}: ${target}`;
    },
  );

  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = flattenRows(text);

  // Remaining block boundaries, then everything else.
  text = text.replace(new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, "gi"), "\n");
  text = text.replace(/<[^>]+>/g, "");

  text = decodeEntities(text);

  /*
   * Whitespace normalisation, line by line.
   *
   * Per-line rather than one global collapse, because the line structure is the only thing carrying
   * the document's shape at this point. Runs of spaces and tabs inside a line go; the newlines stay.
   */
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}
