import { describe, expect, it } from "vitest";

import { takeClip } from "../chunks";
import { NdjsonDecoder } from "../ndjson";
import { remainderToSpeak } from "../reconcile";
import { SentenceSplitter, splitSentences } from "../sentences";

describe("sentences", () => {
  it("splits at full stops, question and exclamation marks, and line breaks", () => {
    expect(splitSentences("You have ₦85,000.00. Is that right? Great!\nNext line")).toEqual([
      "You have ₦85,000.00.",
      "Is that right?",
      "Great!",
      "Next line",
    ]);
  });

  it("keeps amounts, decimals, percentages and abbreviations whole", () => {
    expect(splitSentences("Rates are 2.5% a month, e.g. Carbon. Mr. Bello owes ₦12,500.50 now. Done.")).toEqual([
      "Rates are 2.5% a month, e.g. Carbon.",
      "Mr. Bello owes ₦12,500.50 now.",
      "Done.",
    ]);
  });

  it("works when text arrives a few characters at a time", () => {
    const text = "You spent ₦12,500.50 on food. That is 2.5% more than last month! Want a budget?";
    const s = new SentenceSplitter();
    const out: string[] = [];
    for (let i = 0; i < text.length; i += 3) out.push(...s.push(text.slice(i, i + 3)));
    out.push(...s.flush());
    expect(out).toEqual(splitSentences(text));
    expect(out).toHaveLength(3);
  });

  it("does not finish a sentence on a full stop that may still become a decimal", () => {
    const s = new SentenceSplitter();
    expect(s.push("You owe ₦2.")).toEqual([]);
    expect(s.push("5m in total. ")).toEqual(["You owe ₦2.5m in total."]);
  });

  it("keeps closing quotes and brackets with their sentence", () => {
    expect(splitSentences('He said "pay first." (Then save.) Ok.')).toEqual(['He said "pay first."', "(Then save.)", "Ok."]);
  });
});

describe("clips", () => {
  it("starts with the first sentence alone so Fin speaks sooner", () => {
    const q = ["You can spend ₦199,600 until 30 November.", "That is about ₦6,600 a day.", "Bills are already counted."];
    expect(takeClip(q, { first: true, ended: false })).toBe("You can spend ₦199,600 until 30 November.");
    expect(takeClip(q, { first: false, ended: false })).toBe("That is about ₦6,600 a day. Bills are already counted.");
  });

  it("joins a short first fragment with the next sentence", () => {
    const q = ["Yes.", "You can afford it and keep ₦40,000 aside."];
    expect(takeClip(q, { first: true, ended: false })).toBe("Yes. You can afford it and keep ₦40,000 aside.");
  });

  it("waits briefly for the next sentence when a short fragment arrives alone", () => {
    const q = ["Yes."];
    expect(takeClip(q, { first: true, ended: false })).toBeNull();
    expect(takeClip(q, { first: true, ended: false, waitedForMore: true })).toBe("Yes.");
  });

  it("caps later clips and cuts an over-long sentence at a comma, never mid-word", () => {
    const long = `${"Your rent, school fees and DStv are due soon, ".repeat(8)}so plan ahead.`;
    const q = [long];
    const a = takeClip(q, { first: false, ended: true })!;
    expect(a.length).toBeLessThanOrEqual(280);
    expect(a.endsWith(",")).toBe(true);
    const rest: string[] = [];
    while (q.length) rest.push(takeClip(q, { first: false, ended: true })!);
    expect([a, ...rest].join(" ").replace(/\s+/g, " ")).toBe(long.replace(/\s+/g, " "));
  });
});

describe("ndjson", () => {
  it("joins lines split across chunks and skips torn lines", () => {
    const d = new NdjsonDecoder();
    expect(d.push('{"type":"sta')).toEqual([]);
    expect(d.push('rt"}\n{"type":"ping"}\nnot json\n{"type":"fi')).toEqual([{ type: "start" }, { type: "ping" }]);
    expect(d.push('nal"}')).toEqual([]);
    expect(d.end()).toEqual([{ type: "final" }]);
  });
});

describe("remainderToSpeak", () => {
  it("speaks only what was not streamed", () => {
    const r = remainderToSpeak(["Clear Fairmoney first."], { reply: "Clear Fairmoney first. It costs more.", sentences: ["Clear Fairmoney first.", "It costs more."] });
    expect(r).toEqual({ sentences: ["It costs more."], restated: false });
  });

  it("restates with a bridge when the server corrected the reply after streaming began", () => {
    const r = remainderToSpeak(["Put ₦37,000 aside."], { reply: "Put ₦40,000 aside each month." });
    expect(r.restated).toBe(true);
    expect(r.sentences[0]).toBe("Let me put that more accurately.");
    expect(r.sentences).toContain("Put ₦40,000 aside each month.");
  });

  it("says nothing more when everything was streamed", () => {
    expect(remainderToSpeak(["A.", "B."], { reply: "A. B." })).toEqual({ sentences: [], restated: false });
  });
});
