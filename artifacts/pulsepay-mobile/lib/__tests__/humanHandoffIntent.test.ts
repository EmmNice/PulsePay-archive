import { describe, expect, it } from "vitest";

import { wantsHuman } from "../humanHandoffIntent";

describe("recognises an explicit request for a person", () => {
  const REQUESTS = [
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
    "live agent",
    "human agent",
    "customer service representative",
    "I WANT TO SPEAK TO A HUMAN!!!",
    "HUMAN AGENT NOW",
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
    expect(wantsHuman(undefined as unknown as string)).toBe(false);
    expect(wantsHuman(null as unknown as string)).toBe(false);
    expect(wantsHuman(12345 as unknown as string)).toBe(false);
  });

  it("is not fooled by the word human alone", () => {
    expect(wantsHuman("human")).toBe(false);
    expect(wantsHuman("that is very human of you")).toBe(false);
  });
});
