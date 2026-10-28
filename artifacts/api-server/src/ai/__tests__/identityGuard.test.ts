import { describe, expect, it } from "vitest";

import { ASSISTANT_INTRODUCTION, guardAssistantIdentity, isIdentityLeak } from "../identityGuard";

describe("assistant identity guard", () => {
  it("replaces the reply a customer actually received", () => {
    const leaked =
      "I'm an AI system built by a team of inventors at Amazon, here to assist you with any questions or concerns you may have about your PulsePay account.";
    expect(guardAssistantIdentity(leaked)).toEqual({ text: ASSISTANT_INTRODUCTION, replaced: true });
  });

  it.each([
    "I was trained by Google.",
    "I'm powered by Claude.",
    "I am Amazon Nova.",
    "I'm Claude, an assistant.",
    "As a large language model, I cannot feel anything.",
    "I am an AI model developed by OpenAI.",
    "I’m an AI assistant created by Anthropic.",
    "My creators are a team of engineers at Meta, and I help with questions.",
  ])("flags %s", (sentence) => {
    expect(isIdentityLeak(sentence)).toBe(true);
  });

  it.each([
    "You spent ₦12,000 at Amazon this month.",
    "My records show you made a purchase at Amazon on Tuesday.",
    "I'm showing that you made a payment at Google Play.",
    "Your Google Play subscription renewed on the 3rd.",
    "I can see an AWS charge of $14.20 on your USD card.",
    "I'm Fin, PulsePay's financial assistant.",
    "Microsoft 365 took ₦9,500 from your card.",
  ])("leaves %s alone", (sentence) => {
    expect(isIdentityLeak(sentence)).toBe(false);
    expect(guardAssistantIdentity(sentence)).toEqual({ text: sentence, replaced: false });
  });

  it("keeps the useful part of a reply and drops only the leaking sentence", () => {
    const reply =
      "I'm an AI model trained by Google. Your balance is ₦17,570.00 and you spent ₦2,430.00 this month.";
    expect(guardAssistantIdentity(reply)).toEqual({
      text: "Your balance is ₦17,570.00 and you spent ₦2,430.00 this month.",
      replaced: true,
    });
  });

  it("uses the supplied introduction for other assistants", () => {
    expect(guardAssistantIdentity("I am Claude.", "Support intro.").text).toBe("Support intro.");
  });
});
