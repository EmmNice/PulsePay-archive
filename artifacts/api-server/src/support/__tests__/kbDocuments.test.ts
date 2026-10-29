import { describe, expect, it } from "vitest";
import PDFDocument from "pdfkit";
import {
  chunkText,
  documentKind,
  extractDocumentText,
  keywordsFor,
  questionFor,
} from "../kbDocuments.js";
import { selectEntries } from "../knowledgeBase.js";

function pdfOf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument();
    const parts: Buffer[] = [];
    doc.on("data", (b: Buffer) => parts.push(b));
    doc.on("end", () => resolve(Buffer.concat(parts)));
    for (const l of lines) doc.text(l).moveDown();
    doc.end();
  });
}

const POLICY = [
  "Pending airtime and data",
  "An airtime or data purchase normally completes within a minute. If it still shows Pending after 30 minutes, the network has not confirmed it yet. We check with the provider automatically, and if the provider did not receive the money the full amount is refunded to your wallet.",
  "Card top-ups",
  "Naira card top-ups are paused while we complete testing. Dollar card top-ups show a success screen once the card provider confirms the new balance.",
].join("\n\n");

describe("training documents", () => {
  it("recognises the file types it can read", () => {
    expect(documentKind("Policy.PDF", "")).toBe("pdf");
    expect(documentKind("faq.docx", "")).toBe("docx");
    expect(documentKind("notes.md", "")).toBe("text");
    expect(documentKind("image.png", "image/png")).toBeNull();
  });

  it("splits a document into sections under their headings", () => {
    const chunks = chunkText(POLICY);
    expect(chunks.map((c) => c.heading)).toEqual(["Pending airtime and data", "Card top-ups"]);
    expect(questionFor(chunks[0]!, "Support policy", 0)).toBe("Support policy — Pending airtime and data");
  });

  it("gives each section keywords that let a customer's question find it", () => {
    const chunks = chunkText(POLICY);
    const entries = chunks.map((c, i) => ({
      id: i + 1,
      question: questionFor(c, "Support policy", i),
      answer: c.text,
      keywords: keywordsFor(c, "Support policy"),
      priority: 0,
    }));
    const hit = selectEntries("My data purchase has been pending for over 2 hours", entries);
    expect(hit[0]?.entry.id).toBe(1);
  });

  it("reads the text out of a real PDF", async () => {
    const pdf = await pdfOf(["Refund policy", "If the provider did not receive the money, the full amount is refunded."]);
    const text = await extractDocumentText(pdf, "pdf");
    expect(text).toMatch(/full amount is refunded/);
  });
});
