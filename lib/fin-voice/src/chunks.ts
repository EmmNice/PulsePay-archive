/*
 * Groups sentences into clips. Each clip boundary needs the next clip already downloaded, so the
 * first clip is one sentence (two if the first is a fragment like "Yes.") and later clips take
 * whatever has arrived, up to `nextMaxChars`, small enough to fetch on 3G while the previous plays.
 * A very long sentence is cut at a comma or semicolon, never mid-word.
 */

/** A first sentence shorter than this ("Yes.", "Sure.") waits briefly to be joined by the next. */
export const FIRST_MIN_CHARS = 12;
export const FIRST_MAX_CHARS = 200;
export const NEXT_MAX_CHARS = 280;
/** Later clips on a slow link: each must download while the previous one is still playing. */
export const SLOW_LINK_MAX_CHARS = 150;

function cutLong(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence];
  const out: string[] = [];
  let rest = sentence;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let at = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(": "));
    if (at < max * 0.4) at = window.lastIndexOf(" ");
    if (at <= 0) at = max;
    out.push(rest.slice(0, at + 1).trim());
    rest = rest.slice(at + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Takes the next clip's text from the sentence queue (mutates `queue`), or null if nothing is ready.
 * Until `ended`, a lone first fragment under FIRST_MIN_CHARS waits for the next sentence.
 */
export function takeClip(
  queue: string[],
  opts: { first: boolean; ended: boolean; waitedForMore?: boolean; maxChars?: number },
): string | null {
  if (!queue.length) return null;
  const max = opts.maxChars ?? (opts.first ? FIRST_MAX_CHARS : NEXT_MAX_CHARS);
  // Long sentences are split up front so every element fits.
  for (let i = 0; i < queue.length; i++) {
    if (queue[i]!.length > max) {
      const pieces = cutLong(queue[i]!, max);
      queue.splice(i, 1, ...pieces);
      i += pieces.length - 1;
    }
  }
  let text = queue.shift()!;
  if (opts.first) {
    if (text.length < FIRST_MIN_CHARS && !queue.length && !opts.ended && !opts.waitedForMore) {
      queue.unshift(text);
      return null;
    }
    while (text.length < FIRST_MIN_CHARS && queue.length && text.length + 1 + queue[0]!.length <= max) {
      text = `${text} ${queue.shift()!}`;
    }
    return text;
  }
  while (queue.length && text.length + 1 + queue[0]!.length <= max) {
    text = `${text} ${queue.shift()!}`;
  }
  return text;
}
