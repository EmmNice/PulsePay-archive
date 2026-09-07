/**
 * Throwaway, pass 2: clear up what the emoji left behind in email.ts.
 *
 * Two artefacts:
 *
 *  1. Seven 64px tinted DISCS whose only content was a glyph. Removed whole rather than emptied —
 *     an empty coloured circle above a heading is worse than no circle, and the tint was a different
 *     colour in every template (green for approvals, red for refusals, amber for warnings), which is
 *     the "different colours" problem in its purest form. The heading underneath already says what
 *     happened, in words a screen reader can read.
 *
 *  2. Two inline PILLS that now open with an empty span and a flex gap, so they render with a stray
 *     8px of space before the label. The label stays; the empty span goes.
 *
 * Also picks up U+23F8 PAUSE, which sits outside the emoji blocks the first pass matched.
 */
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "/projects/sandbox/PulsePay/artifacts/api-server/src/email.ts";
let text = readFileSync(FILE, "utf8");
const before = text;
const changes = [];

/* 1. The tinted discs. */
const disc =
  /\n\s*<div style="text-align:center;margin-bottom:24px;">\n\s*<div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#[0-9a-fA-F]{3,6};border-radius:50%;">\n\s*<span style="font-size:32px;"><\/span>\n\s*<\/div>\n\s*<\/div>/g;
const discs = text.match(disc);
if (discs) {
  changes.push(`removed ${discs.length} empty emoji disc(s)`);
  text = text.replace(disc, "");
}

/* 2. The empty span at the head of an inline pill, and the gap it left. */
const pillSpan = /\n\s*<span style="font-size:13px;"><\/span>/g;
const pills = text.match(pillSpan);
if (pills) {
  changes.push(`removed ${pills.length} empty pill glyph span(s)`);
  text = text.replace(pillSpan, "");
}

/* 3. U+23F8 PAUSE, and the space it sat against. */
const pause = /\s?\u23F8\u{FE0F}?\s?/gu;
const pauses = text.match(pause);
if (pauses) {
  changes.push(`stripped ${pauses.length} pause glyph(s)`);
  // A separator, so it collapses to one space and then trims against a tag or a quote.
  text = text.replace(pause, " ").replace(/>\s+([A-Z$])/g, ">$1").replace(/"\s+([A-Z])/g, '"$1');
}

const leftover = text.match(
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{2705}\u{274C}\u{23F8}]/u,
);
if (leftover) {
  console.error("REFUSED: emoji still present:", leftover);
  process.exit(1);
}
if (/<span style="font-size:(?:13|32)px;"><\/span>/.test(text)) {
  console.error("REFUSED: an empty glyph span survived.");
  process.exit(1);
}

if (text === before) {
  console.log("No changes.");
} else {
  writeFileSync(FILE, text);
  console.log(changes.map((c) => `  · ${c}`).join("\n"));
}
