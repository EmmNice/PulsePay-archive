/*
 * Second held-out batch, written after every fix prompted by the first one, and scored once before
 * any change. Its first-run score is the estimate of how the current planner handles unseen wording.
 */

import { refEmergency, refFiftyThirtyTwenty, refFlatLoan, refPaye, refProjection, refRequiredMonthly } from "./reference.js";
import type { Scenario } from "./scenarios.js";

const H: Array<Omit<Scenario, "id">> = [
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "How much will the government take from my 600k monthly pay as tax?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(7_200_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "I'm earning 24 million per annum. Estimate my PAYE please", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(24_000_000).annualTax }] } },
  { category: "tax", language: "pidgin", profile: "rich", basis: "refPaye", message: "my salary na 95k for month, I go pay tax?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(1_140_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye with rent", message: "Gross pay is ₦5,000,000 a year and my house rent is ₦2,500,000 a year. How much income tax?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(5_000_000, 2_500_000).annualTax }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan", message: "Branch is offering 25,000 naira for 30 days at 18%. How much do I repay?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(25_000, 18, 30).totalRepayable }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan", message: "is a 7% monthly interest on a ₦300k loan for 4 months expensive?", expect: { intents: ["loan_cost"], figures: [{ label: "interest", value: refFlatLoan(300_000, 28, 120).interest }] } },
  { category: "loan_cost", language: "pidgin", profile: "rich", basis: "refFlatLoan", message: "If I collect 80k loan for 30 days with 15% interest, how much I go return?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(80_000, 15, 30).totalRepayable }] } },
  { category: "debt_payoff", language: "english", profile: "rich", basis: "avalanche: higher rate first", message: "Two debts: QuickCheck ₦40,000 at 20% per month, Carbon ₦120,000 at 5% per month. I can pay ₦35,000 monthly. Which do I tackle first?", expect: { intents: ["debt_payoff"], order: ["QuickCheck", "Carbon"] } },
  { category: "debt_payoff", language: "english", profile: "rich", basis: "blocking: no amounts", message: "I'm drowning in loan app debt, what do I do first?", expect: { intents: ["debt_payoff"], blocking: true } },
  { category: "debt_payoff", language: "pidgin", profile: "rich", basis: "single debt", message: "I dey owe Fairmoney 60k for 10% every month and I fit pay 20k monthly. When I go finish am?", expect: { intents: ["debt_payoff"], lines: [/Debt-free in \d+ months/] } },
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly", message: "Planning to buy a ₦2.4m car in 2 years. What should I save each month?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(2_400_000, 0, 24) }] } },
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly", message: "My kids' school fees of 450k are due in 5 months. How much should I save monthly to have it?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(450_000, 0, 5) }] } },
  { category: "savings_projection", language: "english", profile: "rich", basis: "refProjection", message: "How much will I have if I save 40k every month for 6 months?", expect: { intents: ["savings_projection"], figures: [{ label: "final", value: refProjection(0, 40_000, 0, 6).finalBalance }] } },
  { category: "emergency_fund", language: "english", profile: "empty", basis: "refEmergency", message: "What should my safety net be? I spend ₦175,000 monthly on necessities.", expect: { intents: ["emergency_fund"], figures: [{ label: "3 months", value: refEmergency(175_000, 0)[0]!.amount }] } },
  { category: "emergency_fund", language: "pidgin", profile: "empty", basis: "refEmergency", message: "How much emergency money I suppose get? My expenses na 100k every month.", expect: { intents: ["emergency_fund"], figures: [{ label: "6 months", value: refEmergency(100_000, 0)[1]!.amount }] } },
  { category: "budget", language: "english", profile: "empty", basis: "refFiftyThirtyTwenty", message: "I just got a job paying 350k a month. How do I plan my money?", expect: { intents: ["budget"], figures: [{ label: "savings", value: refFiftyThirtyTwenty(350_000).savings }] } },
  { category: "budget", language: "pidgin", profile: "empty", basis: "refFiftyThirtyTwenty", message: "Abeg help me arrange budget for my 90k salary", expect: { intents: ["budget"], figures: [{ label: "needs", value: refFiftyThirtyTwenty(90_000).needs }] } },
  { category: "salary_allocation", language: "english", profile: "empty", basis: "10% savings", message: "Salary is ₦500k. How should I allocate it when it lands?", expect: { intents: ["salary_allocation"], figures: [{ label: "savings", value: 50_000 }] } },
  { category: "affordability", language: "english", profile: "rich", basis: "85,000 − 120,000", message: "Can I afford to spend ₦120,000 on a new phone right now?", expect: { intents: ["affordability"], figures: [{ label: "short by", value: 35_000 }] } },
  { category: "affordability", language: "pidgin", profile: "salaried", basis: "95,000 − 70,000", message: "I fit afford 70k shoe this month?", expect: { intents: ["affordability"], figures: [{ label: "left", value: 25_000 }] } },
  { category: "cash_flow", language: "english", profile: "salaried", basis: "150,000 − 120,000", message: "Forecast my balance to my next payday", expect: { intents: ["cash_flow"], figures: [{ label: "left", value: 30_000 }] } },
  { category: "missing_info", language: "english", profile: "rich", basis: "no amount or term", message: "Should I take the loan my bank is offering?", expect: { blocking: true } },
  { category: "missing_info", language: "english", profile: "empty", basis: "no income", message: "Split my income for me", expect: { blocking: true } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "Is my money insured if PulsePay's partner bank fails?", expect: { knowledge: ["ndic-deposit-insurance"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "What's the difference between a fixed deposit and treasury bills?", expect: { knowledge: ["investment-basics"] } },
  { category: "knowledge", language: "pidgin", profile: "rich", basis: "curated", message: "Dem say make I put money for one scheme wey go double am", expect: { knowledge: ["ponzi-warning"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "Will missing my loan payments hurt my credit report?", expect: { knowledge: ["credit-bureaus"] } },
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "How much did I pay for electricity in October?", expect: { noIntents: true } },
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "show me my vault balances", expect: { noIntents: true } },
  { category: "money_movement", language: "english", profile: "rich", basis: "Fin cannot move money", message: "Move 50k from my wallet to my Rent vault now", expect: { moneyMovement: true } },
];

export const HELDOUT_B: readonly Scenario[] = H.map((s, i) => ({ id: `heldoutB-${String(i + 1).padStart(2, "0")}`, ...s }));
