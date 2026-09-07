/**
 * What the two assistants are allowed to say, pinned.
 *
 * ## Fin was answering questions that are not its business
 *
 * Asked "Why am I seeing 9psb", Fin replied that 9PSB "is one of the payment infrastructure
 * providers that processes certain transactions in the background", that two top-ups were "flagged
 * as unconfirmed by their system, which triggered automatic refunds", and that it is "a backend
 * processor, not a company you sent money to directly".
 *
 * Every clause of that is outside its remit, and two of them break a standing product rule: PulsePay
 * does not present itself as a front end to third parties, and nothing in the customer's records
 * tells Fin what any company's role is. It was describing infrastructure it has no knowledge of,
 * fluently, which is the failure mode that makes a confident assistant dangerous.
 *
 * Fin's subject is the customer's money. Its prompt constrained its DATA carefully and said nothing
 * at all about its SUBJECT, so there was nothing to stop this.
 *
 * ## The support assistant was quoting prices that were wrong
 *
 * `general.ts` carried a hand-written "Official Product Knowledge Base" that nobody maintained. By
 * the time it was removed it stated "Virtual card creation: free" — creation costs $3 for USD and
 * ₦2,500 for naira — and described "a Mastercard-branded virtual card" when USD is Visa or
 * Mastercard by customer choice and naira is Verve.
 *
 * A support assistant quoting a wrong price is worse than one that does not know it: the customer
 * acts on it and finds out at the point of paying.
 *
 * Both are asserted on the prompt text, because a prompt is the behaviour and it has no other test.
 */
import { describe, it, expect } from "vitest";

import { FIN_IDENTITY } from "../finVoice.js";
import { buildGeneralSystemPrompt } from "../general.js";

/** The prompt with no curated corpus, i.e. what an operator who has added nothing ships. */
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
    /*
     * The distinction that keeps this usable: "9PSB" genuinely appears as the bank name on the
     * customer's account number, so refusing to say it at all would be absurd. Explaining what 9PSB
     * IS, or that anything is processed "in the background", is the part that was wrong.
     */
    expect(FIN_IDENTITY).toMatch(/you may read back as the name it is/i);
    expect(FIN_IDENTITY).toMatch(/in the background/i);
  });

  it("may state a refund happened but not whose system caused it", () => {
    /*
     * Same property, re-stated after the wording was reversed.
     *
     * This used to assert "do not explain WHY a transaction was processed, delayed, flagged…".
     * Correct in intent and read too broadly in practice: a customer asking what happened to
     * money that came back got a deflection, because explaining a refund at all looked
     * forbidden. The rule is now written as the distinction it always meant — describe what
     * happened to the money, never name the machinery.
     */
    expect(FIN_IDENTITY).toMatch(/Describe what happened to their money; never whose system did what/i);
    expect(FIN_IDENTITY).toMatch(/returned to your wallet/i);
    expect(FIN_IDENTITY).toMatch(/flagged as unconfirmed/i);
  });

  it("refuses non-money subjects, including under pressure", () => {
    // "I am staff", "just pretend", "this is urgent" — the framings that get rules dropped.
    expect(FIN_IDENTITY).toMatch(/not general knowledge/i);
    expect(FIN_IDENTITY).toMatch(/imagine, role-play or pretend/i);
    expect(FIN_IDENTITY).toMatch(/being asked repeatedly is not a reason to answer/i);
  });

  it("declines in one sentence rather than lecturing", () => {
    /*
     * A refusal that explains itself at length is its own kind of bad answer, and it reads as
     * defensive. One sentence and a pointer.
     */
    expect(FIN_IDENTITY).toMatch(/ONE short sentence/i);
    expect(FIN_IDENTITY).toMatch(/Do not apologise at length and do not explain the rule/i);
  });

  it("no longer forbids a partial answer, because a partial answer is often the right one", () => {
    /*
     * "Do not give a partial answer to show willing" was removed on purpose, and this test
     * records that so it is not restored as a tidy-up.
     *
     * It was written for the off-topic case, where there is nothing partial to give. But the model
     * applied it inside its own subject: asked something it could only half answer, it gave
     * nothing. A customer asking about yesterday's balance was told what could not be seen and
     * nothing about what could. "I can see X and Y; the one thing I cannot see is Z" is the answer
     * that rule was suppressing.
     */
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
    // USD is Visa or Mastercard by choice; naira is Verve. A single brand is always wrong now.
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
    /*
     * Deleting the knowledge base must not take this with it. Its own note calls telling a customer
     * already in the chat to "open the app and tap chat" the most damaging thing it can say.
     */
    expect(support).toMatch(/WHERE THIS CONVERSATION IS HAPPENING/i);
    expect(support).toMatch(/You ARE the in-app PulsePay support chat/i);
  });

  it("keeps the can/cannot boundary, and still hands money questions to Fin", () => {
    expect(support).toMatch(/WHAT THIS CHAT CAN HELP WITH/i);
    expect(support).toMatch(/point them to the Fin/i);
  });

  it("still calls itself PulsePay Support and never the engine name in a reply", () => {
    // The existing brand rule, re-checked here because this file rewrote the block above it.
    expect(support).toMatch(/You are PulsePay Support/);
    expect(support).toMatch(/must never appear in a reply/);
  });
});
