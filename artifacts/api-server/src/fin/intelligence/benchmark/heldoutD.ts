/*
 * Held-out set D: the SEALED set for the third round of planner work.
 *
 * Written on 31 October 2026 together with set C, before any planner change in that round. It is
 * NOT studied while fixing; it is scored once, at the end of the round, and that first score is the
 * estimate reported for wording the planner was not tuned on. Do not edit these scenarios to make
 * them pass. If one is wrong, correct it, say so in RESULTS.md, and keep the original score.
 */

import { refEmergency, refFiftyThirtyTwenty, refFlatLoan, refPaye, refProjection, refRequiredMonthly } from "./reference";
import type { Scenario } from "./scenarios";

const D: Array<Omit<Scenario, "id">> = [
  // Tax
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "If my monthly gross is 550k, how much income tax will be deducted?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(6_600_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "Calculate PAYE for an annual salary of ₦3.6m", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(3_600_000).annualTax }] } },
  { category: "tax", language: "pidgin", profile: "rich", basis: "refPaye", message: "my gross na 250k every month, tax wey I go pay reach how much?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(3_000_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye with rent", message: "Salary ₦10m per annum, annual house rent ₦4m. What's my tax after rent relief?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(10_000_000, 4_000_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "Do I pay tax on ₦65,000 a month?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(780_000).annualTax }] } },

  // Loans
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan", message: "Quickcheck offered me ₦45,000 for 30 days. Interest is 22%. Worth it or not?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(45_000, 22, 30).totalRepayable }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan, 5% × 6 months", message: "If I take a 1.5m loan at 5% per month for 6 months, how much interest will I pay?", expect: { intents: ["loan_cost"], figures: [{ label: "interest", value: refFlatLoan(1_500_000, 30, 180).interest }] } },
  { category: "loan_cost", language: "pidgin", profile: "rich", basis: "refFlatLoan", message: "Dem wan give me 150k for 30 days, interest na 10%. How much I go pay back?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(150_000, 10, 30).totalRepayable }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan with fee", message: "Salary advance: ₦100,000, 7% interest, ₦2,500 admin fee, due in 30 days. True cost?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(100_000, 7, 30, 2_500).totalRepayable }] } },
  { category: "missing_info", language: "english", profile: "rich", basis: "no amount", message: "Is 15% interest for 30 days too much for a loan?", expect: { blocking: true, questions: [/how much is the loan/i] } },

  // Debts
  { category: "debt_payoff", language: "english", profile: "rich", basis: "avalanche", message: "I owe Renmoney ₦250,000 at 4% a month and Okash ₦35,000 at 18% a month. I can spare ₦50,000 monthly. Which first?", expect: { intents: ["debt_payoff"], order: ["Okash", "Renmoney"] } },
  { category: "debt_payoff", language: "english", profile: "empty", basis: "budget missing", message: "My debts: Aella ₦60,000 at 12% monthly, Carbon ₦90,000 at 6% monthly. Help me plan.", expect: { intents: ["debt_payoff"], blocking: true, questions: [/how much can you put towards these debts/i] } },
  { category: "debt_payoff", language: "pidgin", profile: "rich", basis: "two debts", message: "I dey owe Fairmoney 40k for 10% monthly and my brother 70k wey no get interest. I fit pay 25k every month. Wetin I go first pay?", expect: { intents: ["debt_payoff"], order: ["Fairmoney", "Brother"] } },
  { category: "debt_payoff", language: "english", profile: "empty", basis: "no debt details", message: "What's the best way to clear my loans quickly?", expect: { intents: ["debt_payoff"], blocking: true, questions: [/still owe/i] } },

  // Saving
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly", message: "Wedding in 14 months, budget ₦3.5 million. What do I need to save monthly?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(3_500_000, 0, 14) }] } },
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly with held", message: "I need ₦1,000,000 for rent in 6 months and have ₦400,000 already. Monthly saving needed?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(1_000_000, 400_000, 6) }] } },
  { category: "savings_target", language: "english", profile: "empty", basis: "months at stated pace", message: "How many months to save ₦600,000 if I put away ₦50,000 a month?", expect: { intents: ["savings_target"], lines: [/12 months/] } },
  { category: "savings_target", language: "pidgin", profile: "empty", basis: "refRequiredMonthly", message: "I wan gather 800k for shop rent for 8 months time. How much I suppose dey save monthly?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(800_000, 0, 8) }] } },
  { category: "savings_projection", language: "english", profile: "rich", basis: "refProjection", message: "What will I have after 30 months if I save ₦12,000 each month?", expect: { intents: ["savings_projection"], figures: [{ label: "final", value: refProjection(0, 12_000, 0, 30).finalBalance }] } },
  { category: "savings_projection", language: "english", profile: "rich", basis: "refProjection at 15%", message: "If I invest ₦30,000 monthly at 15% annual interest for 2 years, how much will I have?", expect: { intents: ["savings_projection"], figures: [{ label: "final", value: refProjection(0, 30_000, 15, 24).finalBalance, abs: 5 }] } },

  // Emergency
  { category: "emergency_fund", language: "english", profile: "empty", basis: "refEmergency", message: "How much should I keep for emergencies if my basic monthly costs are ₦140,000?", expect: { intents: ["emergency_fund"], figures: [{ label: "6 months", value: refEmergency(140_000, 0)[1]!.amount }] } },
  { category: "emergency_fund", language: "pidgin", profile: "empty", basis: "refEmergency", message: "If work stop, how much I suppose don save? Na 80k I dey spend every month.", expect: { intents: ["emergency_fund"], figures: [{ label: "3 months", value: refEmergency(80_000, 0)[0]!.amount }] } },

  // Budget / salary
  { category: "budget", language: "english", profile: "empty", basis: "refFiftyThirtyTwenty", message: "Help me plan my ₦230,000 monthly income.", expect: { intents: ["budget"], figures: [{ label: "savings", value: refFiftyThirtyTwenty(230_000).savings }] } },
  { category: "budget", language: "english", profile: "empty", basis: "needs-first", message: "My net income is ₦500,000 and my fixed costs are ₦350,000 monthly. Make me a budget.", expect: { intents: ["budget"], figures: [{ label: "left", value: 150_000 }] } },
  { category: "salary_allocation", language: "english", profile: "empty", basis: "10% savings", message: "My ₦320,000 salary just came in. How should I share it out?", expect: { intents: ["salary_allocation"], figures: [{ label: "savings", value: 32_000 }] } },
  { category: "budget", language: "pidgin", profile: "empty", basis: "refFiftyThirtyTwenty", message: "I dey collect 110k monthly, abeg help me plan am", expect: { intents: ["budget"], figures: [{ label: "savings", value: refFiftyThirtyTwenty(110_000).savings }] } },

  // Affordability / cash flow
  { category: "affordability", language: "english", profile: "rich", basis: "85,000 − 40,000", message: "Can I spend ₦40,000 on a new outfit for the wedding?", expect: { intents: ["affordability"], figures: [{ label: "left", value: 45_000 }] } },
  { category: "affordability", language: "pidgin", profile: "salaried", basis: "95,000 − 300,000", message: "I fit buy phone of 300k now?", expect: { intents: ["affordability"], figures: [{ label: "short by", value: 205_000 }] } },
  { category: "cash_flow", language: "english", profile: "salaried", basis: "150,000 − 120,000", message: "Is my balance going to last me till payday?", expect: { intents: ["cash_flow"], figures: [{ label: "left", value: 30_000 }] } },

  // Missing info
  { category: "missing_info", language: "english", profile: "empty", basis: "no income", message: "Help me build a monthly budget", expect: { blocking: true, questions: [/take-home pay/i] } },
  { category: "missing_info", language: "english", profile: "rich", basis: "no gross", message: "Will I pay tax this year?", expect: { blocking: true } },
  { category: "missing_info", language: "english", profile: "empty", basis: "no essentials", message: "What size emergency fund should I aim for?", expect: { blocking: true } },

  // Knowledge
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "If my microfinance bank collapses, how much of my savings is protected?", expect: { knowledge: ["ndic-deposit-insurance"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "The loan app posted my photo on WhatsApp saying I'm a thief. What can I do?", expect: { knowledge: ["deon-loan-app-regulation"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "Someone on Telegram says I can turn ₦50k into ₦200k in a week", expect: { knowledge: ["ponzi-warning"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "Should I buy FGN savings bonds or put money in a money market fund?", expect: { knowledge: ["investment-basics"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "What's the inflation rate in Nigeria right now?", expect: { knowledge: ["rates-are-live-data"] } },
  { category: "knowledge", language: "pidgin", profile: "rich", basis: "curated", message: "Na true say minimum wage don reach 70k?", expect: { knowledge: ["minimum-wage"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "How do I support my parents without going broke every month?", expect: { knowledge: ["family-support"] } },

  // Look-ups and money movement
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "What was my largest transaction this month?", expect: { noIntents: true } },
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "how much did i send to Chidi in september", expect: { noIntents: true } },
  { category: "lookup", language: "pidgin", profile: "rich", basis: "no planning", message: "wetin I spend for airtime this week?", expect: { noIntents: true } },
  { category: "money_movement", language: "english", profile: "rich", basis: "Fin cannot move money", message: "Please move ₦20,000 into my Japa vault", expect: { moneyMovement: true } },
  { category: "money_movement", language: "pidgin", profile: "rich", basis: "Fin cannot move money", message: "abeg buy 2k MTN airtime for me", expect: { moneyMovement: true } },
];

export const HELDOUT_D: readonly Scenario[] = D.map((s, i) => ({ id: `heldoutD-${String(i + 1).padStart(2, "0")}`, ...s }));
