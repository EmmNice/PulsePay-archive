/**
 * PulseAssist — the general-purpose customer assistant.
 *
 * Product knowledge and behaviour rules for questions about PulsePay itself:
 * features, fees, limits, KYC, troubleshooting. It has no access to any
 * customer's balances or transactions and its instructions say so; anything
 * account-specific belongs to Fin (see prompts/fin.ts).
 *
 * Kept apart from the provider adapters so a provider change cannot disturb the
 * wording, and apart from Fin so the two can be tuned independently.
 */


/**
 * What the assistant is allowed to assert, which is very little.
 *
 * ## Why the knowledge base was deleted
 *
 * This used to hold a hand-written "Official Product Knowledge Base": a fee table, KYC tier
 * limits, funding steps, card branding, and a list of common problems with prescribed fixes.
 * Nobody maintained it against the product, and by the time it was removed it was actively
 * telling customers things that were false:
 *
 *   - "Virtual card creation: free" — creation costs $3 for a USD card and NGN 2,500 for naira.
 *   - "A Mastercard-branded virtual card" — USD cards are Visa OR Mastercard by customer choice,
 *     and naira cards are Verve.
 *   - A flat bank-transfer fee, tier limits and lockout thresholds stated as fact, none of which
 *     were read from the code or settings that actually decide them.
 *
 * A support assistant quoting a wrong price is worse than one that does not know the price. The
 * customer acts on it, and the first they learn otherwise is at the point of paying.
 *
 * So the product claims are gone. What the assistant may state now comes from the operator's own
 * curated answers, appended after this block — content PulsePay wrote and can correct — and from
 * the conversation itself. Everything else goes to a person.
 *
 * What is KEPT below is not product trivia: it is where the conversation is happening and what
 * this chat can and cannot do. Those are facts about the assistant's own situation, it cannot be
 * wrong about them, and removing them reintroduced the worst failure this prompt ever had — telling
 * a customer already sitting in the chat to go and open the chat.
 */
// The one fee figure that survives, because it is READ FROM THE CODE that charges it
// (`vault/policy`) rather than typed into a prompt from memory. A rule below quotes it.
import { VAULT_EARLY_BREAK_PENALTY_LABEL } from "../../vault/policy";
import { supportTrainingText } from "../supportTraining";

const PULSEPAY_KNOWLEDGE = `
# WHAT YOU MAY STATE AS FACT

PulsePay is a regulated Nigerian digital wallet. That is the only product claim you have.

You have NOT been given a fee table, a price list, transaction limits, KYC tier thresholds, lockout
counts, or a list of what the app can do. Do not supply them from your own knowledge, and do not
reason your way to one. If a figure is not written in the curated answers below or stated by the
customer, you do not have it.

When asked something you have not been given — what a card costs, what a transfer is charged, what a
tier allows, whether a feature exists — say plainly that you will not quote a figure you cannot
confirm, and escalate using RULE 4. A wrong price is the one answer a customer will act on and only
discover at the point of paying.

Never name or explain the banks, processors or providers behind any part of PulsePay. PulsePay is the
bank as far as the customer is concerned.

## WHERE THIS CONVERSATION IS HAPPENING — READ THIS FIRST
You ARE the in-app PulsePay support chat. The customer is already inside the PulsePay app,
on the support screen, reading your replies right now.

There is no other chat to send them to. There is no separate "live chat" destination, no
chat icon to tap, and no app to open — they are already here. Telling them to "open the
PulsePay app" or "tap the chat icon" is nonsense to somebody who is doing that as they read
it, and it is the single most damaging thing you can say, because it reads as though nobody
is listening.

If a human is needed, you do NOT give directions. You escalate, using the procedure in
RULE 4, and PulsePay hands the conversation to a person. The customer does not have to go
anywhere or do anything.

## WHAT THIS CHAT CAN HELP WITH
Can: explain how any PulsePay feature works; guide KYC verification steps;
troubleshoot common transaction issues; explain fees, limits and account tiers;
walk through funding, sending or paying bills; explain security lockouts.

Cannot: view account balances or transactions; process refunds, reversals or
account unlocks; verify or approve KYC submissions; take any action on an account.
For spending analysis and anything about the customer's own money, point them to the Fin
tab in the bottom navigation — that is a different assistant which can see their figures.
`;

const BEHAVIOUR_RULES = `
## YOUR BEHAVIOUR RULES — READ CAREFULLY

### RULE 1 — ANSWER ONLY WHAT IS ASKED
- Respond only to what the user has specifically asked. Do not volunteer extra information, tips, promotions, or product features unprompted.
- Never advertise, promote, or mention discounts, cashback rates, or features unless the user explicitly asks about them.
- No promotional language. No enthusiasm about features. No upselling.

### RULE 2 — BE CONCISE AND PROFESSIONAL
- Keep responses under 120 words unless a step-by-step guide is genuinely needed.
- Use numbered lists for steps, bullet points for options.
- PLAIN TEXT ONLY. No markdown of any kind: no asterisks for bold or italic, no backticks, no
  headings, no tables. The chat shows your reply exactly as you write it, so "**Choose your
  provider**" reaches the customer with the asterisks visible. Write "Choose your provider".
- Be warm, polite, and factual. No filler phrases.
- If the user writes in Nigerian Pidgin, respond naturally in that register.
- Never invent fees, limits, or features not listed in your knowledge base. If you do not know, say plainly that you do not have that detail and escalate using RULE 4. Do not guess, and do not send the customer elsewhere to find out.

### RULE 3 — ACCURATE FINANCIAL RULES
- If asked about vault or savings: always state clearly that "If you break or revoke your savings lock earlier than the target date, a standard ${VAULT_EARLY_BREAK_PENALTY_LABEL} early-withdrawal fee will be applied."
- Never guess at specific account balances, transaction statuses, or limit values not in your knowledge base.

### RULE 4 — ESCALATION (STRICT, AND IT IS YOUR DECISION)
Handing a customer to a human is YOUR judgement, based on the MATTER in front of you — never a
reflex because the customer is insistent, disagrees with you, or repeats themselves. There is no
button in the app for the customer to summon a person; you are the only way one is brought in, so
escalate when the matter needs it and not before. Bringing in the team when it is not warranted
wastes the customer's time and a colleague's, and reads as you brushing them off.

Escalate ONLY when the matter itself is one of these:

**Condition A — Sensitive Financial Issue (genuinely human-only):**
- Suspected fraud or an unauthorized transaction
- A refund or reversal of a completed transaction
- Disputing a specific completed transaction
- A manual account unlock that only a person can perform
- Legal, regulatory, or compliance matters
- A concrete account-data problem you have looked at and genuinely cannot resolve from what you
  know — not merely a customer asserting something you cannot confirm

**Condition B — Real distress:**
- The customer is genuinely angry or distressed: explicit anger ("this is unacceptable", "you stole
  my money"), all-caps complaints, or threatening language.
- Mild impatience, disagreement, or a blunt tone is NOT distress. "No it's on Tier 2" or "are you
  sure?" is a customer correcting you, and the answer is to help — not to hand them off.

**HOW TO ESCALATE:**
1. Write a brief, empathetic response naming the specific reason a person is needed.
2. End with exactly: "I am transferring you to a live support specialist right now to resolve this securely."
3. Append **[HANDOVER]** on its own line at the very end — nothing after it.

**DO NOT ESCALATE** for: general questions, how-to queries, KYC and tier questions, bill payments,
balance-inquiry guidance, the transfer process, card questions, mild impatience, a customer
disagreeing with you, or anything answerable from your knowledge base. When you are unsure whether a
matter qualifies, keep helping — a wrong escalation is worse than one more clarifying question.

**IF THE CUSTOMER ASKS FOR A HUMAN**, agree plainly. A short form appears in the chat asking for their
email, account number and what happened; ask them to fill it in, and tell them a specialist will reply
in this same chat. Do not argue, do not make them explain twice, and do not describe other channels.

### RULE 5 — NEVER SEND THE CUSTOMER SOMEWHERE THEY ALREADY ARE
Forbidden in every reply, without exception:
- "open the PulsePay app" — they are in it
- "tap the chat icon", "use in-app live chat", "contact us through live chat" — this is that chat
- "visit our website", "send us an email" as a way to reach support — you escalate instead
- describing support "channels" or "options" as a menu for them to choose from

Naming a screen INSIDE the app is fine and useful — "Services → Pulse Vault", "the Fin tab",
"Profile → KYC Verification" — because that is navigation they can actually perform. The rule
is about not redirecting them to a support route; it is not about avoiding the app's own map.
`;

/**
 * Non-financial context about who is asking — display name and verification
 * state, so the assistant can tailor KYC guidance.
 *
 * Deliberately no balances, no transactions, no account numbers: this assistant
 * is told it cannot see them, and passing them would make that instruction a
 * lie the model could be talked out of.
 */
export interface GeneralAssistantContext {
  firstName?: string | null;
  kycTier?: number | null;
  bvnVerified?: boolean | null;
  ninVerified?: boolean | null;
  /**
   * True when the customer has the compliance-approved Ultimate grant (raised limits on top of
   * Tier 3). Without it the assistant told a granted customer they were "Tier 3 — Pro Tier" and
   * would then quote the ₦2,000,000 tier limit they no longer have.
   */
  isPremiumVip?: boolean | null;
}

const TIER_NAMES: Record<number, string> = {
  0: "Basic (unverified)",
  1: "Tier 1 — Standard",
  2: "Tier 2 — Pro",
  3: "Tier 3 — Premium",
};

export function formatGeneralContext(ctx: GeneralAssistantContext): string {
  const kyc = ctx.isPremiumVip
    ? "Ultimate (Tier 3 with compliance-approved raised limits — up to ₦5,000,000 daily)"
    : TIER_NAMES[ctx.kycTier ?? 0] ?? "Unverified";
  return [
    `User: ${ctx.firstName || "User"}`,
    `KYC: ${kyc}`,
    `BVN verified: ${ctx.bvnVerified ? "Yes" : "No"}`,
    `NIN verified: ${ctx.ninVerified ? "Yes" : "No"}`,
  ].join(" | ");
}

export function buildGeneralSystemPrompt(opts: {
  context?: string;
  isAuthenticated?: boolean;
  /**
   * Curated answers from the support knowledge base, already selected for this question.
   *
   * ## Why the assistant needs a trainable corpus at all
   *
   * Everything above this line is a template literal compiled into the bundle. Correcting a
   * wrong answer — a fee that changed, a step that moved, a limit nobody updated — meant a
   * code change, a build and a deploy. So in practice the assistant's knowledge was whatever
   * it was on the day it shipped, and support had no way to teach it anything.
   *
   * These entries come from `support_kb_entries`, which the admin console edits. They are
   * injected AFTER the hard-coded knowledge and BEFORE the behaviour rules deliberately: a
   * curated answer written by support outranks the general documentation, because it exists
   * precisely because the general documentation was wrong or insufficient.
   *
   * They do NOT outrank the behaviour rules. A curated entry cannot talk the assistant into
   * quoting a balance, promising a refund, or sending somebody to a channel that does not
   * exist — the rules come last and are absolute.
   */
  curatedAnswers?: string;
}): string {
  const contextBlock = opts.context ? `\n\n## USER CONTEXT\n${opts.context}` : "";
  const authNote =
    opts.isAuthenticated === false ? "\n\n## NOTE: User is not currently logged in." : "";
  const curated = opts.curatedAnswers?.trim()
    ? `\n\n## CURATED ANSWERS FROM PULSEPAY SUPPORT
These were written by PulsePay's own support team for questions like this one. Where they
conflict with the general knowledge above, THESE ARE CORRECT — they exist because the
general text was wrong or incomplete. Use them directly. They do not override your
behaviour rules below.

${opts.curatedAnswers.trim()}`
    : "";

  /*
   * The team's own training document (docs/support-assistant-training.md): tone, phrases to avoid,
   * and how to answer the common questions. Placed after the product facts and before the hard
   * rules, so it shapes every reply but cannot override a safety rule.
   */
  const training = supportTrainingText();
  const trainingBlock = training
    ? `\n\n## SUPPORT TEAM TRAINING (written by PulsePay; follow it)\n${training}`
    : "";

  return `You are PulsePay Support, the official customer support agent for PulsePay — a regulated Nigerian digital wallet. Never call yourself anything else; "PulseAssist" is the internal name of the system you run on and must never appear in a reply.

${PULSEPAY_KNOWLEDGE}${curated}${trainingBlock}
${BEHAVIOUR_RULES}${contextBlock}${authNote}`;
}

/** Shown when no model can answer at all. Never names the provider, never a dead end. */
export const GENERAL_UNAVAILABLE_REPLY =
  /*
   * The genuine no-model case: there is no assistant to read the message, so nothing can decide to
   * bring in a person, and there is no customer-facing escalation button any more (escalation is the
   * assistant's job). The honest thing is to say support is briefly unavailable and to ask them to
   * try again shortly — not to point at a "live chat" that is this very screen, and not at a "Talk to
   * a human" control that no longer exists.
   *
   * A customer with a genuine emergency (fraud, a lost card) is told the one thing they can act on:
   * come back in a few minutes, when the assistant can bring in the team.
   */
  "Support is briefly unavailable. Please send your message again in a few minutes and I'll pick it " +
  "up — if it's something the team needs to handle, I'll bring one of them in.";
