/**
 * A conversation's title has to distinguish it from the others.
 *
 * The brief for conversation history was explicit that a thread should be called
 * something like "Monthly spending review" rather than "Chat 1". Titles are taken from
 * the customer's own first message, which satisfied that — until Fin stopped answering a
 * greeting with a balance.
 *
 * Once "Hello" became a normal way to open a thread, the history list filled with
 * conversations titled "Hello", which distinguishes nothing and fails the brief exactly
 * as badly as "Chat 1" did. So a message with no topic in it is skipped, leaving the
 * title unset for the next message to claim.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../db.js", () => ({ db: { execute: async () => ({ rows: [] }) }, pool: {} }));

const { isTitleWorthy } = await import("../finConversation.js");

describe("a message with no topic in it cannot name a thread", () => {
  it("skips greetings", () => {
    for (const m of ["Hello", "hi", "Hey", "hiya", "Yo", "Good morning", "good evening", "Greetings"]) {
      expect(isTitleWorthy(m), m).toBe(false);
    }
  });

  it("skips thanks and acknowledgements", () => {
    for (const m of ["Thanks", "thank you", "Many thanks", "ok", "Okay", "cool", "Great", "noted", "Got it", "alright", "cheers"]) {
      expect(isTitleWorthy(m), m).toBe(false);
    }
  });

  it("skips bare yes/no and sign-offs", () => {
    for (const m of ["yes", "Yeah", "no", "nope", "never mind", "Bye", "goodbye"]) {
      expect(isTitleWorthy(m), m).toBe(false);
    }
  });

  it("skips small talk", () => {
    for (const m of ["how are you", "How are you?", "what's up", "sup"]) {
      expect(isTitleWorthy(m), m).toBe(false);
    }
  });

  it("skips something too short to describe anything", () => {
    for (const m of ["", " ", "?", "hm", "..", "k"]) {
      expect(isTitleWorthy(m), JSON.stringify(m)).toBe(false);
    }
  });

  it("ignores trailing punctuation and emoji when deciding", () => {
    for (const m of ["Hello!", "thanks...", "ok!!", "Hi 👋", "thanks 🙏"]) {
      expect(isTitleWorthy(m), m).toBe(false);
    }
  });
});

describe("a real question names the thread", () => {
  it("accepts the questions this product actually gets asked", () => {
    for (const m of [
      "What is my account balance?",
      "How much did I spend this month?",
      "Am I spending more than last month?",
      "Why was I charged a fee on my last transfer?",
      "There is a debit on my account for 12000 naira that I did not make",
      "What are my top spending categories?",
    ]) {
      expect(isTitleWorthy(m), m).toBe(true);
    }
  });

  it("accepts a question that merely OPENS with a greeting", () => {
    /*
     * The whole point of anchoring the pattern at both ends. Customers routinely write
     * "hi, why was I charged a fee?" and that is an excellent title.
     */
    for (const m of [
      "hello, why was I charged a fee?",
      "Hi — what is my balance?",
      "Good morning, I need help with a transfer",
      "thanks, but what about last month?",
      "ok so how much did I spend on airtime",
    ]) {
      expect(isTitleWorthy(m), m).toBe(true);
    }
  });

  it("accepts a short but substantive question", () => {
    for (const m of ["my balance", "fees?", "last month", "airtime spend"]) {
      expect(isTitleWorthy(m), m).toBe(true);
    }
  });

  it("does not reject a word that merely CONTAINS a greeting", () => {
    // "Hiya" is a greeting; "hidden" and "yesterday" are not.
    for (const m of ["hidden charges on my card", "yesterday's transfer failed", "no-fee transfers?"]) {
      expect(isTitleWorthy(m), m).toBe(true);
    }
  });
});
