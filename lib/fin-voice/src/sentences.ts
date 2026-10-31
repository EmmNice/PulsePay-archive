/*
 * Sentence boundaries for Fin's spoken replies, on the server (to stream sentences as the model
 * writes them) and on the phone and web (to group them into clips). One implementation, so both ends
 * agree on what "sentence 3" is.
 *
 * A boundary is ".", "!" or "?" followed by whitespace, or a line break. Not a boundary:
 *   - a decimal or amount: "2.5%", "₦12,500.50" (no whitespace after the point);
 *   - a known abbreviation: "e.g. ", "Mr. ", "No. 5", "approx. ";
 *   - a single capital initial: "A. Bello".
 * Closing quotes and brackets stay with the sentence they close.
 */

const ABBREVIATIONS = new Set([
  "e.g", "i.e", "etc", "vs", "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "no", "nos", "approx",
  "est", "ltd", "plc", "inc", "co", "dept", "fig", "jan", "feb", "mar", "apr", "jun", "jul", "aug",
  "sep", "sept", "oct", "nov", "dec", "mon", "tue", "wed", "thu", "fri", "sat", "sun", "a.m", "p.m",
]);

const CLOSERS = new Set(['"', "'", ")", "]", "”", "’"]);

function isAbbreviation(textBeforePeriod: string): boolean {
  const m = /([A-Za-z][A-Za-z.]*)$/.exec(textBeforePeriod);
  if (!m) return false;
  const word = m[1]!.toLowerCase();
  if (ABBREVIATIONS.has(word)) return true;
  // A lone capital initial ("A. Bello"), but not the pronoun "I".
  return /^[A-Z]$/.test(m[1]!) && m[1] !== "I";
}

/**
 * Incremental splitter. `push` returns the sentences completed by the new text; `flush` returns
 * whatever is left when the text has ended.
 */
export class SentenceSplitter {
  private buffer = "";

  push(text: string): string[] {
    this.buffer += text;
    return this.take(false);
  }

  flush(): string[] {
    return this.take(true);
  }

  /** Text received but not yet part of a completed sentence. */
  get pending(): string {
    return this.buffer;
  }

  private take(final: boolean): string[] {
    const out: string[] = [];
    let start = 0;
    const b = this.buffer;
    for (let i = 0; i < b.length; i++) {
      const c = b[i]!;
      if (c === "\n") {
        const s = b.slice(start, i).trim();
        if (s) out.push(s);
        start = i + 1;
        continue;
      }
      if (c !== "." && c !== "!" && c !== "?") continue;
      // Swallow repeated marks and closers: "?!", "...", '."', ".)".
      let end = i + 1;
      while (end < b.length && (b[end] === "." || b[end] === "!" || b[end] === "?" || CLOSERS.has(b[end]!))) end++;
      if (end >= b.length) {
        // Cannot tell yet whether "2." becomes "2.5": wait for the next character, unless the text has ended.
        if (final) break;
        break;
      }
      if (!/\s/.test(b[end]!)) {
        i = end - 1;
        continue;
      }
      if (c === "." && end === i + 1 && isAbbreviation(b.slice(start, i))) {
        i = end - 1;
        continue;
      }
      const s = b.slice(start, end).trim();
      if (s) out.push(s);
      start = end;
      i = end - 1;
    }
    this.buffer = b.slice(start);
    if (final) {
      const rest = this.buffer.trim();
      if (rest) out.push(rest);
      this.buffer = "";
    }
    return out;
  }
}

export function splitSentences(text: string): string[] {
  const s = new SentenceSplitter();
  return [...s.push(String(text ?? "")), ...s.flush()];
}

/** Whitespace-insensitive comparison, used to tell whether a final reply begins with what was already spoken. */
export function normaliseForCompare(text: string): string {
  return String(text ?? "").toLowerCase().replace(/[^a-z0-9₦]+/g, " ").trim();
}
