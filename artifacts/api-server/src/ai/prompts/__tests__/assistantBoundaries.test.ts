import { describe, it, expect } from "vitest";

import { FIN_IDENTITY } from "../finVoice.js";
import { buildGeneralSystemPrompt } from "../general.js";

const support = buildGeneralSystemPrompt({ isAuthenticated: true });

describe("Fin stays on the customer's money", () => {
  it("states what its subject is", () => {
    expect(FIN_IDENTITY).toMatch(/your subject is this customer's MONEY/i);
  });

  it("is forbidden from naming or explaining the companies behind PulsePay", () => {
    expect(FIN_IDENTITY).toMatch(/never name or describe the banks, processors, providers/i);
    expect(FIN_IDENTITY).toMatch(/PulsePay is the bank as far as the customer is concerned/i);
  });

  it("may read back a name on the account without explaining what the company is", () => {
    expect(FIN_IDENTITY).toMatch(/you may read back as the name it is/i);
    expect(FIN_IDENTITY).toMatch(/in the background/i);
  });

  it("may state a refund happened but not whose system caused it", () => {
    expect(FIN_IDENTITY).toMatch(/Describe what happened to their money; never whose system did what/i);
    expect(FIN_IDENTITY).toMatch(/returned to your wallet/i);
    expect(FIN_IDENTITY).toMatch(/flagged as unconfirmed/i);
  });

  it("refuses non-money subjects, including under pressure", () => {
    expect(FIN_IDENTITY).toMatch(/not general knowledge/i);
    expect(FIN_IDENTITY).toMatch(/imagine, role-play or pretend/i);
    expect(FIN_IDENTITY).toMatch(/being asked repeatedly is not a reason to answer/i);
  });

  it("declines in one sentence rather than lecturing", () => {
    expect(FIN_IDENTITY).toMatch(/ONE short sentence/i);
    expect(FIN_IDENTITY).toMatch(/Do not apologise at length and do not explain the rule/i);
  });

  it("no longer forbids a partial answer, because a partial answer is often the right one", () => {
    expect(FIN_IDENTITY).not.toMatch(/do not give a partial answer/i);
    expect(FIN_IDENTITY).toMatch(/give everything around it that you do have/i);
  });
});

describe("the support assistant quotes no figure it was not given", () => {
  it("no longer carries the invented fee table", () => {
    expect(support).not.toMatch(/FEES & CHARGES/i);
    expect(support).not.toMatch(/Virtual card creation: free/i);
    expect(support).not.toMatch(/flat fee/i);
  });

  it("no longer claims a card brand", () => {
    expect(support).not.toMatch(/Mastercard-branded/i);
  });

  it("no longer states tier limits or lockout counts as fact", () => {
    expect(support).not.toMatch(/Tier 1 \(BVN verified\)/i);
    expect(support).not.toMatch(/After 4 consecutive/i);
  });

  it("says explicitly that it has not been given these figures", () => {
    expect(support).toMatch(/you have NOT been given a fee table/i);
    expect(support).toMatch(/do not supply them from your own knowledge/i);
  });

  it("escalates rather than guessing a price", () => {
    expect(support).toMatch(/will not quote a figure you cannot\s+confirm/i);
  });

  it("is still forbidden from naming the providers behind PulsePay", () => {
    expect(support).toMatch(/never name or explain the banks, processors or providers/i);
  });

  it("keeps knowing where it is, which is the one thing it cannot be wrong about", () => {
    expect(support).toMatch(/WHERE THIS CONVERSATION IS HAPPENING/i);
    expect(support).toMatch(/You ARE the in-app PulsePay support chat/i);
  });

  it("keeps the can/cannot boundary, and still hands money questions to Fin", () => {
    expect(support).toMatch(/WHAT THIS CHAT CAN HELP WITH/i);
    expect(support).toMatch(/point them to the Fin/i);
  });

  it("still calls itself PulsePay Support and never the engine name in a reply", () => {
    expect(support).toMatch(/You are PulsePay Support/);
    expect(support).toMatch(/must never appear in a reply/);
  });
});
