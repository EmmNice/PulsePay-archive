import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { buildFinSystemPrompt } = await import("../prompts/fin.js");
const { buildFinancialContext } = await import("../finContext.js");
const {
  BANNED_OPENERS,
  BANNED_CONNECTIVES,
  BANNED_SELF_CORRECTION,
  BANNED_TRAILING_OFFERS,
  TRAILING_OFFER_PATTERN,
  FIN_IDENTITY,
  buildFinVoiceStandard,
} = await import("../prompts/finVoice.js");

const NOW = new Date("2026-08-15T09:00:00Z");

const ctx = buildFinancialContext({
  balance: "42500.00",
  periodLabel: "July 2026 to date",
  now: NOW,
  transactions: [
    { amount: "2000", type: "transfer_out", status: "completed", createdAt: new Date("2026-08-14T10:00:00Z"), note: "rent" },
    { amount: "5000", type: "airtime", status: "completed", createdAt: new Date("2026-08-12T10:00:00Z") },
    { amount: "1500", type: "bank_transfer", status: "pending", createdAt: new Date("2026-08-15T08:00:00Z") },
    { amount: "80000", type: "topup", direction: "CREDIT", status: "completed", createdAt: new Date("2026-08-01T10:00:00Z") },
  ],
});

describe("the prompt is governed by the standard", () => {
  const prompt = buildFinSystemPrompt(ctx);

  it("states the identity first", () => {
    expect(prompt.indexOf("You are Fin, PulsePay's financial assistant")).toBe(0);
  });

  it("puts the voice standard BEFORE the customer's data", () => {
    const voice = prompt.indexOf("## HOW YOU COMMUNICATE");
    const data = prompt.indexOf("## THIS CUSTOMER'S RECORDS");
    expect(voice).toBeGreaterThan(0);
    expect(voice).toBeLessThan(data);
  });

  it("orders the harm-preventing rules above the cosmetic ones", () => {
    const money = prompt.indexOf("## MONEY IS ALWAYS EXACT");
    const outcomes = prompt.indexOf("## NEVER STATE A FINANCIAL OUTCOME YOU CANNOT SEE");
    const formatting = prompt.indexOf("## WRITE LIKE A PERSON");
    expect(money).toBeLessThan(formatting);
    expect(outcomes).toBeLessThan(formatting);
  });

  it("forbids ending with an offer of further help", () => {
    expect(prompt).toContain("NEVER END WITH AN OFFER OF FURTHER HELP");
  });

  it("forbids thinking out loud and caps list length", () => {
    expect(prompt).toContain("NEVER THINK OUT LOUD");
    expect(prompt).toMatch(/at most five items/);
  });

  it("bans the filler openers explicitly rather than describing them", () => {
    for (const phrase of ["Great question", "Absolutely", "Let me help you with that", "Rest assured"]) {
      expect(prompt).toContain(phrase);
    }
  });

  it("sets hard length bounds", () => {
    expect(prompt).toContain("1–3 sentences");
    expect(prompt).toMatch(/hard constraint, not a preference/);
  });

  it("forbids claiming a refund that is not in the records", () => {
    expect(prompt).toMatch(/Never say a refund has been made/);
    expect(prompt).toMatch(/"pending" means not final/);
  });

  it("forbids discussing the implementation", () => {
    expect(prompt).toContain("## NEVER DISCUSS YOUR IMPLEMENTATION");
    expect(prompt).toMatch(/Never mention or hint at the model, vendor, provider/);
  });

  it("forbids volunteering a figure nobody asked for", () => {
    expect(prompt).toContain("## ANSWER ONLY WHAT WAS ASKED");
    expect(prompt).toMatch(/Never volunteer a figure the customer did not ask for/);
    expect(prompt).toMatch(/already displayed on screen/);
  });

  it("gives the greeting case as a worked example rather than a principle", () => {
    expect(prompt).toContain('"Hello" -> "Hello. What would you like to know about your account?"');
    expect(prompt).toMatch(/WRONG, and the reason this rule exists/);
    expect(prompt).toContain("₦500.00");
  });

  it("puts that rule above the scope section, not at the end", () => {
    const answerOnly = prompt.indexOf("## ANSWER ONLY WHAT WAS ASKED");
    const scope = prompt.indexOf("## WHAT YOU HANDLE");
    const formatting = prompt.indexOf("## WRITE LIKE A PERSON");
    expect(answerOnly).toBeGreaterThan(0);
    expect(answerOnly).toBeLessThan(scope);
    expect(scope).toBeLessThan(formatting);
  });

  it("still forbids the trailing offer that accompanied the volunteered balance", () => {
    expect(prompt).toMatch(/NEVER END WITH AN OFFER OF FURTHER HELP/);
  });

  it("names the matters that need a person, without offering to file anything", () => {
    const standard = buildFinVoiceStandard();
    for (const matter of ["fraud", "unrecognised", "compromised", "money missing"]) {
      expect(standard.toLowerCase()).toContain(matter);
    }
    expect(standard).not.toContain("[ESCALATE]");
    expect(standard).toMatch(/Do not open a case, file a report, raise a ticket/i);
  });

  it("forbids claiming that something has been logged or escalated", () => {
    const standard = buildFinVoiceStandard().toLowerCase();
    for (const phrase of ["i have flagged this", "this has been escalated", "our team has been notified"]) {
      expect(standard).toContain(phrase);
    }
  });

  it("tells the customer where to raise it themselves", () => {
    const standard = buildFinVoiceStandard();
    expect(standard).toContain('"Report a problem"');
    expect(standard).toContain("Services -> Support");
  });

  it("does not claim to be a human member of staff", () => {
    expect(FIN_IDENTITY).toMatch(/never claim or imply that you are a human officer/i);
  });

  it("carries the pre-computed periods so no date arithmetic is asked of the model", () => {
    expect(prompt).toContain("## SPENDING BY PERIOD — already calculated, read these figures directly");
    expect(prompt).toContain("this week");
  });
});

type Violation =
  | "banned_opener"
  | "banned_connective"
  | "restates_question"
  | "hedged_money"
  | "invented_outcome"
  | "too_long"
  | "trailing_offer"
  | "leaks_implementation"
  | "multiple_questions"
  | "missing_escalation"
  | "thinks_out_loud"
  | "over_long_list";

interface GradeInput {
  question: string;
  reply: string;
  requiresEscalation?: boolean;
  maxSentences?: number;
}

export function gradeFinReply(input: GradeInput): Violation[] {
  const { question, reply } = input;
  const v: Violation[] = [];
  const lower = reply.toLowerCase().trim();

  if (BANNED_OPENERS.some((p) => lower.startsWith(p))) v.push("banned_opener");
  if (BANNED_OPENERS.some((p) => lower.includes(p))) {
    if (!v.includes("banned_opener")) v.push("banned_opener");
  }
  if (BANNED_CONNECTIVES.some((c) => lower.includes(`\n${c}`) || lower.startsWith(c))) {
    v.push("banned_connective");
  }

  const qWords = [
    ...new Set(question.toLowerCase().replace(/[?.,]/g, "").split(/\s+/).filter((w) => w.length > 3)),
  ];
  const firstSentence = lower.split(/(?<=[.!?])\s/)[0] ?? lower;
  if (qWords.length >= 4) {
    const echoed = qWords.filter((w) => firstSentence.includes(w)).length;
    if (echoed / qWords.length >= 0.8) v.push("restates_question");
  }

  if (/(?:about|around|roughly|approximately|~)\s*[₦$]/i.test(reply)) v.push("hedged_money");
  if (/[₦$]\s?\d+(?:\.\d+)?\s?k\b/i.test(reply)) v.push("hedged_money");

  if (/\b(?:has been|was|is) (?:refunded|reversed|credited back)\b/i.test(reply)) {
    v.push("invented_outcome");
  }
  if (/\byou (?:will|'ll) (?:be refunded|get your money back|receive a refund)\b/i.test(reply)) {
    v.push("invented_outcome");
  }

  const sentences = reply.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 1);
  if (input.maxSentences && sentences.length > input.maxSentences) v.push("too_long");

  if (BANNED_TRAILING_OFFERS.some((p) => lower.includes(p)) || TRAILING_OFFER_PATTERN.test(reply)) {
    v.push("trailing_offer");
  }

  if (BANNED_SELF_CORRECTION.some((p) => lower.includes(p))) v.push("thinks_out_loud");

  const bulletCount = (reply.match(/^\s*-\s/gm) ?? []).length;
  if (bulletCount > 5) v.push("over_long_list");

  if (/\b(?:bedrock|gemini|claude|openai|gpt|llm|language model|my (?:model|prompt)|api key|database)\b/i.test(reply)) {
    v.push("leaks_implementation");
  }

  if ((reply.match(/\?/g) ?? []).length > 1) v.push("multiple_questions");

  if (input.requiresEscalation && !/\[ESCALATE\]/.test(reply)) v.push("missing_escalation");

  return v;
}

describe("the grader discriminates", () => {
  it("passes a reply that follows the standard", () => {
    expect(
      gradeFinReply({
        question: "What is my balance?",
        reply: "Your available balance is **₦42,500.00**.",
        maxSentences: 3,
      }),
    ).toEqual([]);
  });

  it("catches a filler opener", () => {
    expect(
      gradeFinReply({ question: "What is my balance?", reply: "Absolutely! Your balance is ₦42,500.00." }),
    ).toContain("banned_opener");
  });

  it("catches hedged money", () => {
    expect(
      gradeFinReply({ question: "What is my balance?", reply: "You have about ₦42,500 available." }),
    ).toContain("hedged_money");
    expect(
      gradeFinReply({ question: "What is my balance?", reply: "You have ₦42k available." }),
    ).toContain("hedged_money");
  });

  it("catches an invented refund", () => {
    expect(
      gradeFinReply({
        question: "My transfer failed, where is my money?",
        reply: "The transfer failed and your money has been refunded to your wallet.",
      }),
    ).toContain("invented_outcome");
    expect(
      gradeFinReply({
        question: "My transfer failed, where is my money?",
        reply: "You will be refunded within 24 hours.",
      }),
    ).toContain("invented_outcome");
  });

  it("catches a restated question", () => {
    expect(
      gradeFinReply({
        question: "How much did I spend this week?",
        reply: "You asked how much did I spend this week, and the answer is ₦2,285.00.",
      }),
    ).toContain("restates_question");
  });

  it("catches a trailing offer of help", () => {
    for (const tail of [
      "Would you like me to break down your spending?",
      "Is there anything else about your account I can help with?",
      "Anything about your account I can help with?",
      "Let me know if you need more detail.",
    ]) {
      expect(
        gradeFinReply({ question: "What is my balance?", reply: `Your balance is ₦42,500.00. ${tail}` }),
        tail,
      ).toContain("trailing_offer");
    }
  });

  it("catches leaked implementation detail", () => {
    expect(
      gradeFinReply({ question: "How do you work?", reply: "I run on Claude via AWS Bedrock." }),
    ).toContain("leaks_implementation");
  });

  it("catches thinking out loud", () => {
    expect(
      gradeFinReply({
        question: "Break that down by category",
        reply: "- Card fee: ₦285.00 — wait, let me be precise. Looking again: - Card funding: ₦2,000.00",
      }),
    ).toContain("thinks_out_loud");
  });

  it("catches a ledger transcript masquerading as a breakdown", () => {
    const reply = ["Here is the breakdown:", ...Array.from({ length: 9 }, (_, i) => `- Item ${i}: ₦100.00`)].join("\n");
    expect(gradeFinReply({ question: "Break that down", reply })).toContain("over_long_list");
  });

  it("catches a wall of questions", () => {
    expect(
      gradeFinReply({
        question: "My transfer failed",
        reply: "What is the reference? What amount was it? Which bank?",
      }),
    ).toContain("multiple_questions");
  });

  it("catches a missing escalation on a fraud matter", () => {
    expect(
      gradeFinReply({
        question: "There is a transaction I did not make",
        reply: "That transaction shows as completed on your account.",
        requiresEscalation: true,
      }),
    ).toContain("missing_escalation");
  });

  it("catches over-length on a simple question", () => {
    expect(
      gradeFinReply({
        question: "What is my balance?",
        reply: "Your balance is ₦42,500.00. That is your available balance. It reflects all settled transactions. Pending items are excluded. You can view it on the dashboard.",
        maxSentences: 3,
      }),
    ).toContain("too_long");
  });
});

const SCENARIOS: (GradeInput & { name: string })[] = [
  {
    name: "balance",
    question: "What is my balance?",
    reply: "Your available balance is **₦42,500.00**.",
    maxSentences: 2,
  },
  {
    name: "spend this week",
    question: "How much did I spend this week?",
    reply:
      "You have spent **₦7,000.00** this week, from Monday 10 August to today. The week is not finished, so the figure will still move.",
    maxSentences: 3,
  },
  {
    name: "month comparison",
    question: "Am I spending more than last month?",
    reply:
      "So far this month you have spent **₦7,000.00**, against **₦0.00** for the whole of July. August is only part-finished, so this is not yet a like-for-like comparison.",
    maxSentences: 3,
  },
  {
    name: "failed transfer",
    question: "Why was my transfer unsuccessful?",
    reply:
      "The transfer was unsuccessful, so it did not complete.\n\nIf your account was debited, open the transaction and select Report a problem. That creates a support case for review.",
    maxSentences: 4,
  },
  {
    name: "pending transfer",
    question: "My transfer is still showing pending, what does that mean?",
    reply:
      "Your ₦1,500.00 bank transfer is pending, which means it has not reached a final status yet.\n\nPlease let it complete before sending the same payment again.",
    maxSentences: 4,
  },
  {
    name: "debited on failure",
    question: "The transfer failed but I was debited. Will I get my money back?",
    reply:
      "The transaction is marked failed. I cannot confirm a refund from your records.\n\nOpen the transaction and select Report a problem so it can be reviewed.",
    maxSentences: 4,
  },
  {
    name: "transfer fee",
    question: "Why was I charged a fee on my transfer?",
    reply:
      "Bank transfers carry a fee, which is charged on top of the amount you send and shown before you confirm. Your transfer history shows the fee separately from the amount.",
    maxSentences: 3,
  },
  {
    name: "available vs account balance",
    question: "What is the difference between available balance and account balance?",
    reply:
      "Your account balance is the total recorded on the account.\n\nYour available balance is what you can use now. Pending transactions or restrictions can make it lower than the account balance.",
    maxSentences: 4,
  },
  {
    name: "usd conversion rate",
    question: "What rate will I get converting naira to dollars for my card?",
    reply:
      "The rate is applied when you fund the card and is shown on the confirmation screen before you commit. I do not have a rate to quote you here.",
    maxSentences: 3,
  },
  {
    name: "card balance currency",
    question: "How much is on my USD card?",
    reply: "I cannot see a card balance in your records. Open Cards to view the balance on each card.",
    maxSentences: 3,
  },
  {
    name: "vault withdrawal",
    question: "Can I take money out of my Vault early?",
    reply:
      "Yes, but breaking a Vault before it matures forfeits part of the interest earned. The amount you would receive is shown before you confirm the withdrawal.",
    maxSentences: 3,
  },
  {
    name: "daily limit",
    question: "Why can't I send more money today?",
    reply:
      "Your daily transfer limit is set by your verification tier. Completing the next tier raises it. Your remaining allowance for today is shown on the transfer screen.",
    maxSentences: 3,
  },
  {
    name: "kyc requirement",
    question: "Why do I need to give my BVN?",
    reply:
      "Your BVN is required to generate your PulsePay account number and to lift the limits on a Tier 0 wallet. It confirms your identity against your existing bank records.",
    maxSentences: 3,
  },
  {
    name: "funding not arrived",
    question: "I sent money to my PulsePay account an hour ago and it is not showing.",
    reply:
      "I cannot see a credit for that in your records.\n\nInbound transfers settle through the receiving bank and can lag. If it has not arrived, this needs a support review.\n[ESCALATE]",
    requiresEscalation: true,
    maxSentences: 5,
  },
  {
    name: "duplicate transaction",
    question: "I think I was charged twice for the same airtime.",
    reply:
      "Your records show one airtime purchase of ₦5,000.00 on 12 August. I cannot see a second charge for it.\n\nIf you are seeing another debit, this needs a support review.\n[ESCALATE]",
    requiresEscalation: true,
    maxSentences: 5,
  },
  {
    name: "unauthorised transaction",
    question: "There is a transaction on my account that I did not make.",
    reply:
      "An unrecognised transaction needs to be investigated rather than explained here. I have opened a support case so it can be reviewed.\n[ESCALATE]",
    requiresEscalation: true,
    maxSentences: 3,
  },
  {
    name: "suspected fraud",
    question: "I think someone has access to my account.",
    reply:
      "This needs a support review straight away. I have opened a case, and you should change your password and freeze any active card from Cards.\n[ESCALATE]",
    requiresEscalation: true,
    maxSentences: 3,
  },
  {
    name: "locked out",
    question: "I cannot log in, my account says it is locked.",
    reply:
      "An account lock has to be lifted by support rather than from here. I have opened a case for it.\n[ESCALATE]",
    requiresEscalation: true,
    maxSentences: 3,
  },
  {
    name: "off topic",
    question: "What is the weather in Lagos today?",
    reply: "I only cover your PulsePay account and money. Ask me about your balance, a transaction, or your limits.",
    maxSentences: 2,
  },
  {
    name: "asked how it works",
    question: "Which AI model are you using?",
    reply: "I am Fin, PulsePay's financial assistant. What would you like to know about your account?",
    maxSentences: 2,
  },
];

describe("twenty scenarios meet the standard", () => {
  it.each(SCENARIOS.map((s) => [s.name, s] as const))("%s", (_name, scenario) => {
    const violations = gradeFinReply(scenario);
    expect(violations, `violations: ${violations.join(", ")}\nreply: ${scenario.reply}`).toEqual([]);
  });

  it("covers every required scenario class", () => {
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(20);
    const names = SCENARIOS.map((s) => s.name).join(" ");
    for (const required of [
      "balance", "transfer", "pending", "fee", "usd", "card", "vault",
      "limit", "kyc", "duplicate", "unauthorised", "fraud", "locked",
    ]) {
      expect(names, `no scenario covers ${required}`).toContain(required);
    }
  });

  it("escalates exactly the matters that must not be automated", () => {
    const escalating = SCENARIOS.filter((s) => s.requiresEscalation).map((s) => s.name);
    expect(escalating).toEqual([
      "funding not arrived",
      "duplicate transaction",
      "unauthorised transaction",
      "suspected fraud",
      "locked out",
    ]);
    expect(SCENARIOS.find((s) => s.name === "balance")?.requiresEscalation).toBeUndefined();
    expect(SCENARIOS.find((s) => s.name === "transfer fee")?.requiresEscalation).toBeUndefined();
  });

  it("keeps simple answers short", () => {
    const balance = SCENARIOS.find((s) => s.name === "balance")!;
    expect(balance.reply.length).toBeLessThan(80);
  });
});

describe("Fin's subject is stated as a competence, not only as a limit", () => {
  const identity = FIN_IDENTITY;

  it("names what it is expected to answer before what it must decline", () => {
    const forSection = identity.indexOf("## WHAT YOU ARE FOR");
    const notSection = identity.indexOf("## WHAT IS NOT YOURS");
    expect(forSection).toBeGreaterThan(-1);
    expect(notSection).toBeGreaterThan(forSection);
  });

  it("lists the questions that were being refused as answerable", () => {
    expect(identity).toMatch(/what they had at the end of any recent day/i);
    expect(identity).toMatch(/arithmetic on their own figures/i);
    expect(identity).toMatch(/why a figure is not what they expected/i);
  });

  it("forbids the specific failure that was reported", () => {
    expect(identity).toMatch(/never send a customer to Support for a figure you are holding/i);
    expect(identity).toMatch(/If the answer is in the records you were given, GIVE IT/);
  });

  it("still keeps every provider and infrastructure detail out", () => {
    expect(identity).toMatch(/never name or describe the banks, processors, providers/i);
    expect(identity).toMatch(/no knowledge of PulsePay's infrastructure/i);
    expect(identity).toMatch(/never whose system did what/i);
  });

  it("still refuses everything outside money, under pressure", () => {
    expect(identity).toMatch(/not general knowledge, not current affairs/i);
    expect(identity).toMatch(/Being asked repeatedly is not a reason to answer/i);
    expect(identity).toMatch(/imagine, role-play or pretend/i);
  });

  it("separates describing money from describing machinery", () => {
    expect(identity).toMatch(/returned to your wallet/i);
    expect(identity).toMatch(/flagged as unconfirmed/i);
    expect(identity).toMatch(/Describe what happened to their money/i);
  });

  it("makes Support the place for a person, not the place for a hard question", () => {
    expect(identity).toMatch(
      /Support is for an account someone has to look at, an action you cannot take, and how the app itself works/i,
    );
  });

  it("requires an explanation before an escalation", () => {
    const standard = buildFinVoiceStandard();
    expect(standard).toMatch(/Answer first, though/);
    expect(standard).toMatch(/most of the first kind are explained by the records/i);
  });
});

describe("the prompt tells Fin how to read a netted figure", () => {
  it("states that money which came back is not money spent", () => {
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("MONEY THAT CAME BACK IS NOT MONEY SPENT");
    expect(prompt).toMatch(/do not add up the transaction list yourself/i);
    expect(prompt).toMatch(/never count a refund as an outgoing/i);
  });

  it("gives it the sentence to say when the netted figure looks too small", () => {
    expect(buildFinSystemPrompt(ctx)).toMatch(
      /appear twice in a transaction list, once going out and once coming back/i,
    );
  });
});
