import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_CURATED,
  MIN_MATCH_SCORE,
  formatCuratedAnswers,
  parseKeywords,
  scoreEntry,
  selectEntries,
  tokenise,
  type KbEntry,
} from "../knowledgeBase";
import { GENERAL_UNAVAILABLE_REPLY, buildGeneralSystemPrompt } from "../../ai/prompts/general";

const entry = (over: Partial<KbEntry> = {}): KbEntry => ({
  id: 1,
  question: "How do I fund my wallet?",
  answer: "Transfer to your PulsePay account number from any bank.",
  keywords: "fund, add money, top up",
  priority: 0,
  ...over,
});

describe("tokenising a question", () => {
  it("drops function words that carry no retrieval signal", () => {
    expect(tokenise("How do I fund my wallet?")).toEqual(["fund", "wallet"]);
  });

  it("KEEPS digits and the naira sign, which carry the most specific meaning here", () => {
    expect(tokenise("what is the ₦10 fee for tier 2")).toContain("₦10");
    expect(tokenise("what is the ₦10 fee for tier 2")).toContain("2");
    expect(tokenise("is 9psb down")).toContain("9psb");
  });

  it("survives punctuation and empty input", () => {
    expect(tokenise("charged  twice!!! why???")).toEqual(["charged", "twice"]);
    expect(tokenise("")).toEqual([]);
    expect(tokenise(null as unknown as string)).toEqual([]);
  });
});

describe("an operator's keyword field", () => {
  it("splits on commas and keeps multi-word phrases intact", () => {
    expect(parseKeywords("charged twice, double debit, money gone")).toEqual([
      "charged twice",
      "double debit",
      "money gone",
    ]);
  });

  it("ignores empty and single-character fragments", () => {
    expect(parseKeywords("a, , fund,")).toEqual(["fund"]);
  });
});

describe("scoring", () => {
  it("scores a curated phrase highest, because somebody chose it deliberately", () => {
    const phrase = scoreEntry("I was charged twice for airtime", entry({ keywords: "charged twice" }));
    const single = scoreEntry("I was charged twice for airtime", entry({ keywords: "charged" }));
    expect(phrase.score).toBeGreaterThan(single.score);
    expect(phrase.matched).toContain("charged twice");
  });

  it("scores incidental overlap with the entry's own question only weakly", () => {
    const incidental = scoreEntry("wallet", entry({ keywords: "nothing-relevant" }));
    expect(incidental.score).toBeLessThan(MIN_MATCH_SCORE);
  });

  it("adds priority so an operator can force a close contest", () => {
    const low = scoreEntry("fund my wallet", entry({ keywords: "fund", priority: 0 }));
    const high = scoreEntry("fund my wallet", entry({ keywords: "fund", priority: 5 }));
    expect(high.score).toBe(low.score + 5);
  });

  it("does not add priority to an entry that matched nothing", () => {
    const s = scoreEntry("how do I freeze my card", entry({ keywords: "electricity", priority: 99 }));
    expect(s.score).toBe(0);
  });
});

describe("selecting what reaches the model", () => {
  const corpus: KbEntry[] = [
    entry({ id: 1, keywords: "fund, add money" }),
    entry({ id: 2, question: "Why was I charged twice?", keywords: "charged twice, double debit" }),
    entry({ id: 3, question: "How do I freeze my card?", keywords: "freeze card" }),
  ];

  it("returns the relevant entry and not the others", () => {
    const picked = selectEntries("I was charged twice", corpus);
    expect(picked.map((p) => p.entry.id)).toEqual([2]);
  });

  it("returns NOTHING when nothing matches well, rather than a weak guess", () => {
    expect(selectEntries("what is the weather in Lagos", corpus)).toEqual([]);
  });

  it("caps how many reach the prompt, so curated text cannot crowd out the safety rules", () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      entry({ id: i + 1, keywords: "charged twice" }),
    );
    expect(selectEntries("charged twice", many).length).toBe(MAX_CURATED);
  });

  it("orders by score, then priority, then id — deterministically", () => {
    const tied = [
      entry({ id: 7, keywords: "charged twice", priority: 1 }),
      entry({ id: 3, keywords: "charged twice", priority: 1 }),
      entry({ id: 5, keywords: "charged twice", priority: 9 }),
    ];
    expect(selectEntries("charged twice", tied).map((p) => p.entry.id)).toEqual([5, 3, 7]);
  });
});

describe("rendering for the prompt", () => {
  it("is empty for no matches, so no heading is injected", () => {
    expect(formatCuratedAnswers([])).toBe("");
  });

  it("labels each answer so one cannot read as a general instruction", () => {
    const out = formatCuratedAnswers(selectEntries("fund my wallet", [entry()]));
    expect(out).toContain("1. Q:");
    expect(out).toContain("A:");
  });
});

describe("the prompt no longer sends a customer where they already are", () => {
  const prompt = buildGeneralSystemPrompt({ isAuthenticated: true });

  it("states plainly that this IS the in-app chat", () => {
    expect(prompt).toMatch(/you are the in-app pulsepay support chat/i);
    expect(prompt).toMatch(/already inside the pulsepay app/i);
  });

  it("no longer offers 'in-app live chat' as a separate destination", () => {
    expect(prompt).not.toMatch(/## SUPPORT CHANNELS/);
    expect(prompt).not.toMatch(/In-app live chat: real agents/);
  });

  it("forbids the two sentences the customer actually received", () => {
    expect(prompt).toMatch(/open the PulsePay app/);
    expect(prompt).toMatch(/tap the chat icon/);
    expect(prompt).toMatch(/RULE 5 — NEVER SEND THE CUSTOMER SOMEWHERE THEY ALREADY ARE/);
  });

  it("still allows naming screens inside the app, which is real navigation", () => {
    expect(prompt).toMatch(/Naming a screen INSIDE the app is fine/);
  });

  it("agrees when asked for a person and points to the in-chat form", () => {
    expect(prompt).toMatch(/IF THE CUSTOMER ASKS FOR A HUMAN/);
    expect(prompt).toMatch(/agree plainly/i);
    expect(prompt).toMatch(/form appears in the chat/i);
  });

  it("carries the team's own training document, written as plain text outside the code", () => {
    expect(prompt).toMatch(/SUPPORT TEAM TRAINING/);
    expect(prompt).toMatch(/Airtime or data is pending/);
    expect(prompt).toMatch(/I understand your frustration/);
  });

  it("makes escalation the assistant's decision, tied to the matter not the customer's insistence", () => {
    expect(prompt).toMatch(/it is your decision/i);
    // The specific over-escalation the customer hit: a blunt correction must not trigger a handoff.
    expect(prompt).toMatch(/No it's on Tier 2/);
    expect(prompt).toMatch(/There is no\s*\n?\s*button in the app for the customer to summon a person/i);
  });

  it("the degraded reply points at no dead end and no button that no longer exists", () => {
    expect(GENERAL_UNAVAILABLE_REPLY).not.toMatch(/live chat/i);
    expect(GENERAL_UNAVAILABLE_REPLY).not.toMatch(/talk to a human/i);
    expect(GENERAL_UNAVAILABLE_REPLY).toMatch(/send your message again/i);
  });
});

describe("curated answers are injected with the right authority", () => {
  const curated = "1. Q: Why was I charged twice?\n   A: Bills are refunded automatically.";

  it("appear above the behaviour rules, so the rules still win", () => {
    const prompt = buildGeneralSystemPrompt({ curatedAnswers: curated });
    expect(prompt.indexOf(curated)).toBeLessThan(prompt.indexOf("YOUR BEHAVIOUR RULES"));
  });

  it("are marked as outranking the general documentation", () => {
    const prompt = buildGeneralSystemPrompt({ curatedAnswers: curated });
    expect(prompt).toMatch(/THESE ARE CORRECT/);
    expect(prompt).toMatch(/do not override your\s*\n?behaviour rules/i);
  });

  it("inject no heading at all when there are none", () => {
    const prompt = buildGeneralSystemPrompt({});
    expect(prompt).not.toMatch(/CURATED ANSWERS/);
  });
});

describe("the migration ships the tables the centre needs", () => {
  const src = readFileSync(join(__dirname, "..", "..", "migrate_support_ai.ts"), "utf8");

  it("creates both tables idempotently", () => {
    expect(src).toContain("CREATE TABLE IF NOT EXISTS support_kb_entries");
    expect(src).toContain("CREATE TABLE IF NOT EXISTS support_handoffs");
  });

  it("makes the customer-quotable handoff reference unique", () => {
    expect(src).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS support_handoffs_reference_idx/);
  });

  it("indexes the account number, because that is the lookup the panel is built on", () => {
    expect(src).toMatch(/support_handoffs_account_idx/);
  });

  it("is registered at boot as non-fatal", () => {
    const app = readFileSync(join(__dirname, "..", "..", "app.ts"), "utf8");
    expect(app).toContain("runSupportAiMigration()");
    const at = app.indexOf("runSupportAiMigration()");
    expect(app.slice(at, at + 400)).toMatch(/catch/);
    expect(app.slice(at, at + 600)).toMatch(/continuing to serve/);
  });
});
