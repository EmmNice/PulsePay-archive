/**
 * The complaint that produced this file: a customer typed "I want to speak to a human" and
 * the assistant replied with a list of support channels — one of which was "in-app live
 * chat", the conversation they were already having — and no person was ever told.
 *
 * The negative cases below matter more than the positive ones. A missed request costs one
 * extra message. A false positive interrupts a perfectly good answer with a form demanding an
 * account number, which reads as the assistant refusing to help.
 */
import { describe, expect, it } from "vitest";

import { wantsHuman } from "../humanHandoffIntent";

describe("recognises an explicit request for a person", () => {
  const REQUESTS = [
    // The exact sentence from the complaint.
    "I want to speak to a human",
    "i want to talk to a human",
    "Can I speak to a human?",
    "can i talk to someone",
    "I need to speak with a real person",
    "let me talk to an agent",
    "talk to agent",
    "please connect me to a representative",
    "transfer me to a human",
    "put me through to customer care",
    "get me a human",
    "give me an agent",
    "I need a human",
    "I need an agent please",
    "i want a real person not a bot",
    "escalate to a person",
    "can i chat with someone real",
    "speak to your supervisor",
    "I would prefer to speak to a person",
    // Standalone phrases that carry the intent on their own.
    "live agent",
    "human agent",
    "customer service representative",
    // Shouting, which is how this usually arrives.
    "I WANT TO SPEAK TO A HUMAN!!!",
    "HUMAN AGENT NOW",
    // Nigerian Pidgin.
    "abeg i wan talk to person",
    "make i talk to somebody",
    "i wan talk to agent",
  ];

  for (const message of REQUESTS) {
    it(`escalates: ${message}`, () => {
      expect(wantsHuman(message)).toBe(true);
    });
  }
});

describe("does not fire on questions about the assistant itself", () => {
  /*
   * These are the highest-risk false positives, because several contain both the verb and the
   * noun the request patterns look for. "Am I talking to a human?" is structurally identical
   * to "Can I talk to a human?" and means the opposite.
   */
  const ABOUT_THE_BOT = [
    "are you a human?",
    "Are you a real person?",
    "are u human",
    "am I talking to a human?",
    "am i speaking to a real person",
    "who am i talking to",
    "is this a bot?",
    "is this a real person",
    "you are a robot",
    "you're a bot aren't you",
  ];

  for (const message of ABOUT_THE_BOT) {
    it(`does not escalate: ${message}`, () => {
      expect(wantsHuman(message)).toBe(false);
    });
  }
});

describe("does not fire on ordinary support questions", () => {
  const ORDINARY = [
    "what are the transfer fees",
    "how do I fund my wallet",
    "my airtime did not arrive",
    "how long does tier 2 verification take",
    "I forgot my transfer pin",
    "does a human review my KYC documents?",
    "will a human check my ID upload",
    "how do I buy data for my phone",
    "my transfer failed but the money left my wallet",
    "what is the early withdrawal fee on the vault",
    "can I pay my electricity bill here",
    "how many people can I send money to in a day",
    "I want to upgrade my account",
    "I need to change my email address",
    "I want a virtual card",
    "how do I talk to my bank about a chargeback",
    "",
    "   ",
  ];

  for (const message of ORDINARY) {
    it(`does not escalate: ${JSON.stringify(message)}`, () => {
      expect(wantsHuman(message)).toBe(false);
    });
  }
});

describe("input handling", () => {
  it("survives punctuation, casing and repeated whitespace", () => {
    expect(wantsHuman("...I WANT   to   SPEAK to a HUMAN!!!")).toBe(true);
  });

  it("does not throw on non-string input", () => {
    // The caller passes a TextInput value, which is always a string — but a crash in the
    // send path would lose the customer's message, so this must never be the thing that
    // throws.
    expect(wantsHuman(undefined as unknown as string)).toBe(false);
    expect(wantsHuman(null as unknown as string)).toBe(false);
    expect(wantsHuman(12345 as unknown as string)).toBe(false);
  });

  it("is not fooled by the word human alone", () => {
    // The single most important negative: bare mentions must not escalate, or every
    // conversation about verification turns into a queue entry.
    expect(wantsHuman("human")).toBe(false);
    expect(wantsHuman("that is very human of you")).toBe(false);
  });
});
