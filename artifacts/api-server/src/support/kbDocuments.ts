/**
 * Training documents for the support knowledge base.
 *
 * An admin drops a PDF, Word (.docx), Markdown or text file. Its text is extracted, split into
 * sections of a few paragraphs, and each section becomes an ordinary knowledge-base entry with
 * keywords taken from its own words. The assistant then finds and quotes those sections exactly as
 * it does hand-written answers, so a policy manual or FAQ sheet trains it without retyping.
 */
import { tokenise } from "./knowledgeBase.js";

export const KB_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const KB_CHUNK_TARGET_CHARS = 1100;
export const KB_CHUNK_MAX_CHARS = 1800;
export const KB_MAX_CHUNKS = 400;

export type KbDocumentKind = "pdf" | "docx" | "text";

export function documentKind(filename: string, mime: string): KbDocumentKind | null {
  const name = filename.toLowerCase();
  const m = (mime || "").toLowerCase();
  if (name.endsWith(".pdf") || m === "application/pdf") return "pdf";
  if (name.endsWith(".docx") || m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return "docx";
  }
  if (/\.(txt|md|markdown|csv)$/.test(name) || m.startsWith("text/")) return "text";
  return null;
}

export async function extractDocumentText(buffer: Buffer, kind: KbDocumentKind): Promise<string> {
  if (kind === "pdf") {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { text } = await extractText(pdf, { mergePages: false });
    return (Array.isArray(text) ? text : [text]).join("\n\n");
  }
  if (kind === "docx") {
    const mammoth = await import("mammoth");
    const out = await (mammoth as any).extractRawText({ buffer });
    return String(out?.value ?? "");
  }
  return buffer.toString("utf8");
}

/** Collapse spacing and drop page furniture, keeping paragraph breaks. */
export function cleanText(raw: string): string {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ")
    .replace(/[ \t\u00A0]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => !/^(page\s*)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?$/i.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface KbChunk {
  heading: string | null;
  text: string;
}

function looksLikeHeading(line: string): boolean {
  if (!line || line.length > 90) return false;
  if (/^#{1,6}\s+\S/.test(line)) return true;
  if (/[.!?,;:]$/.test(line) && !/\?$/.test(line)) return false;
  const words = line.split(/\s+/);
  if (words.length > 12) return false;
  // "Card top-ups", "HOW TO RESET YOUR PIN", "3. Refunds", "What if my transfer fails?"
  return /^(\d+(\.\d+)*[.)]?\s+)?[A-Z]/.test(line) && (line === line.toUpperCase() || /\?$/.test(line) || words.length <= 8);
}

/**
 * Sections of about KB_CHUNK_TARGET_CHARS, broken at paragraph boundaries, each carrying the
 * nearest heading above it so a customer's question can match the topic as well as the words.
 */
export function chunkText(text: string): KbChunk[] {
  const paragraphs = cleanText(text).split(/\n{2,}|\n(?=#{1,6}\s)/).map((p) => p.trim()).filter(Boolean);
  const chunks: KbChunk[] = [];
  let heading: string | null = null;
  let buf: string[] = [];
  let size = 0;

  const flush = () => {
    const body = buf.join("\n\n").trim();
    if (body.length >= 40) chunks.push({ heading, text: body });
    buf = [];
    size = 0;
  };

  for (const para of paragraphs) {
    const lines = para.split("\n");
    if (lines.length === 1 && looksLikeHeading(lines[0]!)) {
      flush();
      heading = lines[0]!.replace(/^#{1,6}\s+/, "").trim();
      continue;
    }
    if (size + para.length > KB_CHUNK_TARGET_CHARS && size > 0) flush();
    if (para.length > KB_CHUNK_MAX_CHARS) {
      // One very long paragraph: split at sentence ends.
      let rest = para;
      while (rest.length > KB_CHUNK_MAX_CHARS) {
        const cut = Math.max(rest.lastIndexOf(". ", KB_CHUNK_TARGET_CHARS), KB_CHUNK_TARGET_CHARS / 2);
        buf.push(rest.slice(0, cut + 1).trim());
        flush();
        rest = rest.slice(cut + 1).trim();
      }
      if (rest) {
        buf.push(rest);
        size += rest.length;
      }
      continue;
    }
    buf.push(para);
    size += para.length;
    if (chunks.length >= KB_MAX_CHUNKS) break;
  }
  flush();
  return chunks.slice(0, KB_MAX_CHUNKS);
}

const GENERIC = new Set([
  "pulsepay", "customer", "customers", "also", "may", "any", "all", "more", "into", "only", "one",
  "two", "use", "used", "using", "via", "each", "than", "other", "been", "being", "after", "before",
  "about", "over", "under", "such", "some", "these", "those", "here", "very", "make", "made",
]);

/**
 * Keywords for a section: its heading's words, plus the words and two-word phrases it uses most.
 * Matching a keyword is what lets the assistant pick a section, so these are the section's own
 * vocabulary rather than anything invented.
 */
export function keywordsFor(chunk: KbChunk, documentTitle: string, max = 14): string {
  const tokens = tokenise(chunk.text).filter((t) => t.length >= 3 && !GENERIC.has(t) && !/^\d+$/.test(t));
  const counts = new Map<string, number>();
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  const bigrams = new Map<string, number>();
  for (let i = 0; i < tokens.length - 1; i++) {
    const bg = `${tokens[i]} ${tokens[i + 1]}`;
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }

  const out: string[] = [];
  const add = (k: string) => {
    const v = k.trim().toLowerCase();
    if (v.length >= 3 && !out.includes(v)) out.push(v);
  };
  for (const t of tokenise(chunk.heading ?? "")) if (t.length >= 3 && !GENERIC.has(t)) add(t);
  [...bigrams.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 4).forEach(([k]) => add(k));
  [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).forEach(([k]) => {
    if (out.length < max) add(k);
  });
  void documentTitle;
  return out.slice(0, max).join(", ");
}

/** The question line an entry is filed under: "Refund policy — Failed card top-ups". */
export function questionFor(chunk: KbChunk, documentTitle: string, index: number): string {
  const lead = chunk.heading ?? chunk.text.split(/(?<=[.?!])\s/)[0]!.slice(0, 120);
  return `${documentTitle} — ${lead || `Section ${index + 1}`}`.slice(0, 500);
}
