/**
 * The support assistant's trainable answers, and the prompt bug that made it useless.
 *
 * ## The reported failure
 *
 * A customer typed "I want to speak to a human". The assistant replied:
 *
 *   "Live support is available through: In-app live chat — real agents during business hours;
 *    Email — for formal complaints. To reach them fastest, open the PulsePay app and tap the
 *    chat icon."
 *
 * They were inside the PulsePay app, in that chat, reading it. Nothing in the prompt told the
 * model where the conversation was happening, and `## SUPPORT CHANNELS` positively listed
 * "in-app live chat" as a DIFFERENT destination — so the model did the helpful thing with the
 * information it had and sent them to where they already were.
 *
 * ## The second failure, which is why there is a corpus at all
 *
 * The assistant's entire knowledge was a template literal compiled into the bundle. Fixing a
 * wrong answer meant a code deploy, so the support team — the only people who discover which
 * answers are wrong — could not fix one.
 */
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
    // Support questions are mostly function words. Without this, "how do I fund my wallet" and
    // "how do I freeze my card" share four tokens and every entry scores alike.
    expect(tokenise("How do I fund my wallet?")).toEqual(["fund", "wallet"]);
  });

  it("KEEPS digits and the naira sign, which carry the most specific meaning here", () => {
    // "tier 2", "₦10", "24 hours", "9psb" — a tokeniser that dropped these would lose the
    // most identifying part of the question.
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
    // Operators naturally write phrases. "charged twice" must stay one term, because that is
    // the whole reason phrase matching scores highest.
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
    // Sharing a word with the question text is not curation, so it is a tie-breaker at most.
    const incidental = scoreEntry("wallet", entry({ keywords: "nothing-relevant" }));
    expect(incidental.score).toBeLessThan(MIN_MATCH_SCORE);
  });

  it("adds priority so an operator can force a close contest", () => {
    const low = scoreEntry("fund my wallet", entry({ keywords: "fund", priority: 0 }));
    const high = scoreEntry("fund my wallet", entry({ keywords: "fund", priority: 5 }));
    expect(high.score).toBe(low.score + 5);
  });

  it("does not add priority to an entry that matched nothing", () => {
    // Otherwise a high-priority entry would float to the top of every unrelated question.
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
    /*
     * The most important property here. The prompt tells the model that curated answers are
     * authoritative and outrank its own knowledge — so handing it a barely-related entry is
     * worse than handing it none. An empty result lets the assistant fall back to what it
     * actually knows.
     */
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
    /*
     * This was the exact cause. The prompt listed three SUPPORT CHANNELS, one of which was
     * "In-app live chat: real agents", so the model had been handed a menu of other places to
     * send somebody who was already in the only one that exists.
     */
    expect(prompt).not.toMatch(/## SUPPORT CHANNELS/);
    expect(prompt).not.toMatch(/In-app live chat: real agents/);
  });

  it("forbids the two sentences the customer actually received", () => {
    expect(prompt).toMatch(/open the PulsePay app/);
    expect(prompt).toMatch(/tap the chat icon/);
    // Present as PROHIBITIONS, under a rule that names them as forbidden.
    expect(prompt).toMatch(/RULE 5 — NEVER SEND THE CUSTOMER SOMEWHERE THEY ALREADY ARE/);
  });

  it("still allows naming screens inside the app, which is real navigation", () => {
    // The rule must not overcorrect into refusing to tell somebody where a feature is.
    expect(prompt).toMatch(/Naming a screen INSIDE the app is fine/);
  });

  it("treats 'I want to speak to a human' as an escalation, not a question to answer", () => {
    expect(prompt).toMatch(/WHEN THE CUSTOMER ASKS FOR A HUMAN, ESCALATE/);
    expect(prompt).toMatch(/Never\s+answer it with a list of ways to contact support/i);
  });

  it("the degraded reply names an action available from this screen", () => {
    // It used to say "Please use live chat for immediate help" — a dead end handed to somebody
    // the assistant had already failed.
    expect(GENERAL_UNAVAILABLE_REPLY).not.toMatch(/live chat/i);
    expect(GENERAL_UNAVAILABLE_REPLY).toMatch(/talk to a human/i);
  });
});

describe("curated answers are injected with the right authority", () => {
  const curated = "1. Q: Why was I charged twice?\n   A: Bills are refunded automatically.";

  it("appear above the behaviour rules, so the rules still win", () => {
    /*
     * Ordering is a safety property. A curated entry must be able to correct a fee or a step,
     * and must NOT be able to talk the assistant into quoting a balance or promising a refund —
     * so the behaviour rules come last and are absolute.
     */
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
    // Two handoffs sharing a reference means an agent opens the wrong person's request.
    expect(src).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS support_handoffs_reference_idx/);
  });

  it("indexes the account number, because that is the lookup the panel is built on", () => {
    expect(src).toMatch(/support_handoffs_account_idx/);
  });

  it("is registered at boot as non-fatal", () => {
    const app = readFileSync(join(__dirname, "..", "..", "app.ts"), "utf8");
    expect(app).toContain("runSupportAiMigration()");
    const at = app.indexOf("runSupportAiMigration()");
    // Inside a try/catch that logs and continues — no money path reads these tables.
    expect(app.slice(at, at + 400)).toMatch(/catch/);
    expect(app.slice(at, at + 600)).toMatch(/continuing to serve/);
  });
});
