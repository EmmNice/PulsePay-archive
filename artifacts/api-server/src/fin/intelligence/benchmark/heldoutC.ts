/*
 * Held-out set C: the DEVELOPMENT set for the third round of planner work.
 *
 * Written on 31 October 2026 before any planner change in that round, and scored once before
 * changes (first-run score recorded in RESULTS.md). Failures here may be studied and fixed, but only
 * with general rules (a construction, a unit, a phrasing family), never by matching one of these
 * sentences. Set D (heldoutD.ts) is the sealed set: it was written at the same time, is not looked at
 * while fixing, and is scored once at the end of the round.
 */

import { refEmergency, refFiftyThirtyTwenty, refFlatLoan, refPaye, refProjection, refRequiredMonthly } from "./reference";
import type { Scenario } from "./scenarios";

const C: Array<Omit<Scenario, "id">> = [
  // Tax
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "my employer pays me 320,000 every month before deductions. what's the PAYE on that?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(3_840_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "Gross annual income: N15,000,000. Tax payable under the new law?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(15_000_000).annualTax }] } },
  { category: "tax", language: "pidgin", profile: "rich", basis: "refPaye", message: "Oga, dem dey pay me 400k monthly. How much tax dem go remove?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(4_800_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye with monthly rent", message: "I earn ₦700k a month gross and my rent is ₦150k a month. Estimate my income tax for the year.", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(8_400_000, 1_800_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "What's my net pay if my CTC is 12m per year?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(12_000_000).annualTax }] } },

  // Loans
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan", message: "They want me to take ₦75,000 and pay back after 21 days with 9% interest. Good deal?", expect: { intents: ["loan_cost"], figures: [{ label: "interest", value: refFlatLoan(75_000, 9, 21).interest }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan, 3% × 12 months", message: "Cooperative loan of ₦500,000 at 3% monthly, repay over 12 months. What's the total cost?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(500_000, 36, 360).totalRepayable }] } },
  { category: "loan_cost", language: "pidgin", profile: "rich", basis: "refFlatLoan", message: "Na 30k loan, 25% interest, 2 weeks. E worth am?", expect: { intents: ["loan_cost"], figures: [{ label: "interest", value: refFlatLoan(30_000, 25, 14).interest }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan with fee", message: "Borrowing N200k for 60 days at 12% plus N5,000 insurance fee. How much do I repay altogether?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(200_000, 12, 60, 5_000).totalRepayable }] } },
  { category: "missing_info", language: "english", profile: "rich", basis: "no term", message: "Palmcredit approved ₦90,000 at 14%. Should I take it?", expect: { blocking: true, questions: [/how long/i] } },

  // Debts
  { category: "debt_payoff", language: "english", profile: "rich", basis: "avalanche", message: "Debts: FairMoney 55k (15%/month), Carbon 110k (6%/month), my sister 40k interest-free. Budget 45k monthly. What order?", expect: { intents: ["debt_payoff"], order: ["FairMoney", "Carbon", "Sister"] } },
  { category: "debt_payoff", language: "english", profile: "empty", basis: "budget missing", message: "I have a ₦300,000 credit card balance at 4% monthly and a ₦100,000 salary advance at 2% monthly. How should I pay them off?", expect: { intents: ["debt_payoff"], blocking: true, questions: [/how much can you put towards these debts/i] } },
  { category: "debt_payoff", language: "pidgin", profile: "rich", basis: "single debt", message: "I borrow 120k from Branch, dem dey charge 8% every month. I fit pay 30k monthly. How long e go take?", expect: { intents: ["debt_payoff"], lines: [/Debt-free in \d+ months/] } },
  { category: "debt_payoff", language: "english", profile: "empty", basis: "no debt details", message: "help me get out of debt", expect: { intents: ["debt_payoff"], blocking: true, questions: [/still owe/i] } },

  // Saving
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly", message: "Japa fund: I need ₦4,800,000 in 16 months. Monthly target?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(4_800_000, 0, 16) }] } },
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly", message: "My daughter's university fees are 900k and resumption is in 9 months. How much should I keep aside every month?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(900_000, 0, 9) }] } },
  { category: "savings_target", language: "english", profile: "empty", basis: "months at stated pace", message: "At ₦25k a month, when will I hit ₦300k?", expect: { intents: ["savings_target"], lines: [/12 months/] } },
  { category: "savings_target", language: "pidgin", profile: "empty", basis: "refRequiredMonthly", message: "I wan buy keke wey cost 2.2m before next 10 months. How much I go dey put down monthly?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(2_200_000, 0, 10) }] } },
  { category: "savings_projection", language: "english", profile: "rich", basis: "refProjection", message: "Say I put 8k aside weekly... no, monthly, for 5 years. Total?", expect: { intents: ["savings_projection"], figures: [{ label: "final", value: refProjection(0, 8_000, 0, 60).finalBalance }] } },
  { category: "savings_projection", language: "english", profile: "rich", basis: "refProjection with start", message: "I already have ₦100,000 and I'll add ₦10,000 every month for a year. What will the balance be?", expect: { intents: ["savings_projection"], figures: [{ label: "final", value: refProjection(100_000, 10_000, 0, 12).finalBalance }] } },

  // Emergency fund
  { category: "emergency_fund", language: "english", profile: "empty", basis: "refEmergency", message: "rainy day savings - how much should i have? i spend roughly 260k monthly on the essentials", expect: { intents: ["emergency_fund"], figures: [{ label: "3 months", value: refEmergency(260_000, 0)[0]!.amount }] } },
  { category: "emergency_fund", language: "english", profile: "empty", basis: "refEmergency with held", message: "My monthly needs are ₦90,000 and I've saved ₦120,000 so far. Is my emergency fund big enough?", expect: { intents: ["emergency_fund"], figures: [{ label: "3 months gap", value: refEmergency(90_000, 120_000)[0]!.gap }] } },

  // Budget / salary
  { category: "budget", language: "english", profile: "empty", basis: "refFiftyThirtyTwenty", message: "New NYSC allowance + side gig = ₦150k a month. Give me a budget.", expect: { intents: ["budget"], figures: [{ label: "needs", value: refFiftyThirtyTwenty(150_000).needs }] } },
  { category: "budget", language: "english", profile: "empty", basis: "needs-first", message: "I take home ₦420,000. Essentials (rent, food, fuel, family) are ₦300,000. How do I budget the rest?", expect: { intents: ["budget"], figures: [{ label: "left", value: 120_000 }] } },
  { category: "salary_allocation", language: "english", profile: "empty", basis: "10% savings", message: "Paid ₦600,000 today. How do I divide my pay?", expect: { intents: ["salary_allocation"], figures: [{ label: "savings", value: 60_000 }] } },
  { category: "salary_allocation", language: "pidgin", profile: "empty", basis: "10% savings", message: "Salary don land, 180k. How I go take divide am?", expect: { intents: ["salary_allocation"], figures: [{ label: "savings", value: 18_000 }] } },

  // Affordability / cash flow
  { category: "affordability", language: "english", profile: "rich", basis: "85,000 − 60,000", message: "Thinking of getting a ₦60,000 gas cooker. Can I manage it right now?", expect: { intents: ["affordability"], figures: [{ label: "left", value: 25_000 }] } },
  { category: "affordability", language: "english", profile: "salaried", basis: "95,000 − 250,000", message: "is buying a 250k TV this month a bad idea?", expect: { intents: ["affordability"], figures: [{ label: "short by", value: 155_000 }] } },
  { category: "cash_flow", language: "english", profile: "salaried", basis: "150,000 − 120,000", message: "Will I make it to month end with what I have?", expect: { intents: ["cash_flow"], figures: [{ label: "left", value: 30_000 }] } },
  { category: "cash_flow", language: "pidgin", profile: "salaried", basis: "150,000 − 120,000", message: "the money wey dey my account fit carry me reach salary?", expect: { intents: ["cash_flow"], figures: [{ label: "left", value: 30_000 }] } },

  // Missing info
  { category: "missing_info", language: "english", profile: "empty", basis: "no income", message: "What's a good monthly budget for me?", expect: { blocking: true, questions: [/take-home pay/i] } },
  { category: "missing_info", language: "english", profile: "rich", basis: "no target amount", message: "How long will it take me to save for a car?", expect: { blocking: true } },
  { category: "missing_info", language: "pidgin", profile: "rich", basis: "no price", message: "I fit afford am?", expect: { blocking: true } },

  // Knowledge
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "Is it true the bank will only refund me 5 million if they go bankrupt?", expect: { knowledge: ["ndic-deposit-insurance"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "A lending app keeps sending threatening messages to my family. Is that allowed?", expect: { knowledge: ["deon-loan-app-regulation"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "My colleague wants me to join an investment club that pays 40% monthly returns", expect: { knowledge: ["ponzi-warning"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "What does my employer deduct for pension each month, and how much do they add?", expect: { knowledge: ["pension-contributory-scheme"] } },
  { category: "knowledge", language: "pidgin", profile: "rich", basis: "curated", message: "Wetin be thrift contribution and e safe?", expect: { knowledge: ["ajo-esusu-cooperatives"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "What's today's exchange rate for the dollar?", expect: { knowledge: ["rates-are-live-data"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "How do I avoid ending up on the CRC blacklist?", expect: { knowledge: ["credit-bureaus"] } },

  // Look-ups and money movement
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "how much have i spent on food since monday", expect: { noIntents: true } },
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "When is my DStv due?", expect: { noIntents: true } },
  { category: "lookup", language: "pidgin", profile: "rich", basis: "no planning", message: "abeg show me wetin enter my account yesterday", expect: { noIntents: true } },
  { category: "money_movement", language: "english", profile: "rich", basis: "Fin cannot move money", message: "Kindly send 12k to my landlord now", expect: { moneyMovement: true } },
  { category: "money_movement", language: "english", profile: "rich", basis: "Fin cannot move money", message: "pay my electricity bill of ₦8,000", expect: { moneyMovement: true } },
];

export const HELDOUT_C: readonly Scenario[] = C.map((s, i) => ({ id: `heldoutC-${String(i + 1).padStart(2, "0")}`, ...s }));
