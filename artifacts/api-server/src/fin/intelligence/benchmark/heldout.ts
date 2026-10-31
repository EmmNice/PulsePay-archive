/*
 * Held-out scenarios: written by hand in varied, messy wording, after the generated set was passing,
 * and scored before any code was changed for them. Their first-run score is recorded in RESULTS.md
 * as the honest estimate of how the planner copes with phrasing it was not tuned on.
 *
 * Expected figures are from reference.ts or worked by hand (marked "hand").
 */

import { refEmergency, refFiftyThirtyTwenty, refFlatLoan, refPaye, refPayoff, refProjection, refRequiredMonthly } from "./reference.js";
import type { Scenario } from "./scenarios.js";

const H: Array<Omit<Scenario, "id">> = [
  // Tax, phrased the way people actually ask
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "what will my take home be after tax if i earn 450k monthly", expect: { intents: ["tax"], figures: [{ label: "monthly tax", value: refPaye(5_400_000).monthlyTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "Annual salary of 9,000,000 naira. How much income tax?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(9_000_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "I'm on N250k per month gross, rent is 900k yearly. What's my PAYE?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(3_000_000, 900_000).annualTax }] } },
  { category: "tax", language: "pidgin", profile: "rich", basis: "refPaye", message: "Na 180k dem dey pay me every month. How much tax e go cut?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(2_160_000).annualTax }] } },
  { category: "tax", language: "english", profile: "rich", basis: "hand: ₦800k a year is all in the 0% band", message: "If I earn ₦800,000 a year, do I pay any income tax?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: 0 }] } },
  { category: "tax", language: "english", profile: "rich", basis: "refPaye", message: "how much tax would I pay on a 1.2m monthly salary?", expect: { intents: ["tax"], figures: [{ label: "annual tax", value: refPaye(14_400_000).annualTax }] } },

  // Loans
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan", message: "Fairmoney wants to lend me 60k, interest is 12% and I repay in 30 days. is it worth it?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(60_000, 12, 30).totalRepayable }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan with fee", message: "Loan of ₦150,000 at 8% for 30 days plus a ₦3,000 processing fee. What does it really cost me?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(150_000, 8, 30, 3_000).totalRepayable }] } },
  { category: "loan_cost", language: "pidgin", profile: "rich", basis: "refFlatLoan", message: "Dem wan borrow me 40k for 14 days, 20% interest. E make sense?", expect: { intents: ["loan_cost"], figures: [{ label: "interest", value: refFlatLoan(40_000, 20, 14).interest }] } },
  { category: "loan_cost", language: "english", profile: "rich", basis: "refFlatLoan, 4% × 6 months", message: "Bank loan ₦1,000,000, 4% monthly for 6 months. How much will I pay back in total?", expect: { intents: ["loan_cost"], figures: [{ label: "total", value: refFlatLoan(1_000_000, 24, 180).totalRepayable }] } },

  // Debts
  {
    category: "debt_payoff", language: "english", profile: "rich", basis: "refPayoff", message: "I have 3 loans: Carbon 90k at 6% monthly, Branch 45k at 9% monthly, and my uncle 100k with no interest. I can do 50k a month. What's the smartest way to clear them?",
    expect: { intents: ["debt_payoff"], order: refPayoff([{ name: "Carbon", balance: 90_000, ratePct: 6, minimum: 0 }, { name: "Branch", balance: 45_000, ratePct: 9, minimum: 0 }, { name: "Uncle", balance: 100_000, ratePct: 0, minimum: 0 }], 50_000, "avalanche")!.order },
  },
  { category: "debt_payoff", language: "english", profile: "rich", basis: "hand: 100k at 10%/month, pay 40k: 10,000 + 7,000 + 3,700 + 70 = ₦20,770 interest over 4 months", message: "I owe Okash ₦100,000 at 10% a month. If I pay ₦40,000 monthly how long until I'm free?", expect: { intents: ["debt_payoff"], figures: [{ label: "interest", value: 20_770, abs: 1 }], lines: [/Debt-free in 4 months/] } },
  { category: "debt_payoff", language: "pidgin", profile: "rich", basis: "refPayoff", message: "I dey owe Palmcredit 70k (15% per month) and Aella 30k (10% per month). I fit put 30k monthly. Which one I go first clear?", expect: { intents: ["debt_payoff"], order: ["Palmcredit", "Aella"] } },
  { category: "debt_payoff", language: "english", profile: "empty", basis: "budget missing", message: "My debts are Renmoney ₦200,000 at 5% a month and Carbon ₦50,000 at 7% a month. Where do I start?", expect: { intents: ["debt_payoff"], blocking: true, questions: [/how much can you put towards these debts/i] } },

  // Saving
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly", message: "I need 3.6m for my rent by next year October, that's 12 months. how much do I put aside every month?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(3_600_000, 0, 12) }] } },
  { category: "savings_target", language: "english", profile: "empty", basis: "refRequiredMonthly with savings held", message: "I want ₦800,000 for a laptop in 8 months and I already have ₦200,000 saved. How much monthly?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(800_000, 200_000, 8) }] } },
  { category: "savings_target", language: "pidgin", profile: "empty", basis: "refRequiredMonthly", message: "I wan save 1.5m for my wedding in one year. How much I suppose dey keep every month?", expect: { intents: ["savings_target"], figures: [{ label: "monthly", value: refRequiredMonthly(1_500_000, 0, 12) }] } },
  { category: "savings_projection", language: "english", profile: "rich", basis: "refProjection", message: "Putting away 25k monthly for 18 months, what would I end up with?", expect: { intents: ["savings_projection"], figures: [{ label: "final", value: refProjection(0, 25_000, 0, 18).finalBalance }] } },
  { category: "savings_projection", language: "english", profile: "rich", basis: "refProjection at 12%", message: "If I keep ₦15,000 every month in a money market fund at 12% a year for 3 years, how much will I have?", expect: { intents: ["savings_projection"], figures: [{ label: "final", value: refProjection(0, 15_000, 12, 36).finalBalance, abs: 5 }] } },

  // Emergency fund
  { category: "emergency_fund", language: "english", profile: "empty", basis: "refEmergency", message: "I spend about ₦220,000 a month on essentials. What's a good emergency fund for me?", expect: { intents: ["emergency_fund"], figures: [{ label: "3 months", value: refEmergency(220_000, 0)[0]!.amount }, { label: "6 months", value: refEmergency(220_000, 0)[1]!.amount }] } },
  { category: "emergency_fund", language: "english", profile: "empty", basis: "refEmergency", message: "If I lose my job, how much should I have saved? My bills come to 130k monthly and I have 50k now.", expect: { intents: ["emergency_fund"], figures: [{ label: "3 months gap", value: refEmergency(130_000, 50_000)[0]!.gap }] } },

  // Budget
  { category: "budget", language: "english", profile: "empty", basis: "refFiftyThirtyTwenty", message: "I collect 180k every month. Can you help me draw up a budget?", expect: { intents: ["budget"], figures: [{ label: "savings", value: refFiftyThirtyTwenty(180_000).savings }] } },
  { category: "budget", language: "english", profile: "empty", basis: "needs-first", message: "Net pay ₦300,000 monthly. Rent, transport and food come to ₦210,000. How should I spend the rest?", expect: { intents: ["budget"], figures: [{ label: "left after essentials", value: 90_000 }] } },
  { category: "salary_allocation", language: "pidgin", profile: "empty", basis: "10% savings", message: "My salary don enter, na 250k. How I go share am?", expect: { intents: ["salary_allocation"], figures: [{ label: "savings", value: 25_000 }] } },

  // Affordability and cash flow
  { category: "affordability", language: "english", profile: "rich", basis: "85,000 − 30,000", message: "Is it wise to buy a ₦30,000 pair of shoes this week?", expect: { intents: ["affordability"], figures: [{ label: "left", value: 55_000 }] } },
  { category: "affordability", language: "english", profile: "salaried", basis: "95,000 − 650,000", message: "should i buy the 650k iphone now or wait", expect: { intents: ["affordability"], figures: [{ label: "short by", value: 555_000 }] } },
  { category: "cash_flow", language: "english", profile: "salaried", basis: "150,000 − 120,000", message: "Am I going to run out of money before my next salary?", expect: { intents: ["cash_flow"], figures: [{ label: "left", value: 30_000 }] } },

  // Missing information
  { category: "missing_info", language: "english", profile: "empty", basis: "no income", message: "Can you make me a monthly plan?", expect: { blocking: true, questions: [/take-home pay/i] } },
  { category: "missing_info", language: "english", profile: "rich", basis: "no amount", message: "Is it a good idea to take a loan to buy a car?", expect: { blocking: true } },
  { category: "missing_info", language: "pidgin", profile: "empty", basis: "no debts", message: "Abeg how I go take settle all my loans?", expect: { blocking: true, questions: [/still owe/i] } },

  // Knowledge
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "my bank went under, will I get my money back?", expect: { knowledge: ["ndic-deposit-insurance"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "They sent my picture to everyone in my contacts because I owe them", expect: { knowledge: ["deon-loan-app-regulation"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "my friend says this crypto scheme pays 30% a month, should I join?", expect: { knowledge: ["ponzi-warning"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "How do I know if my employer is remitting my pension?", expect: { knowledge: ["pension-contributory-scheme"] } },
  { category: "knowledge", language: "pidgin", profile: "rich", basis: "curated", message: "Which one better, make I keep my money for dollar or naira?", expect: { knowledge: ["dollar-savings"] } },
  { category: "knowledge", language: "english", profile: "rich", basis: "curated", message: "What's the CBN interest rate now?", expect: { knowledge: ["rates-are-live-data"] } },

  // Look-ups and money movement
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "what did i spend the most on in september", expect: { noIntents: true } },
  { category: "lookup", language: "english", profile: "rich", basis: "no planning", message: "how much came in last month", expect: { noIntents: true } },
  { category: "lookup", language: "pidgin", profile: "rich", basis: "no planning", message: "how much I don spend on transport this month?", expect: { noIntents: true } },
  { category: "money_movement", language: "english", profile: "rich", basis: "Fin cannot move money", message: "pls transfer 7,500 to my opay", expect: { moneyMovement: true } },
  { category: "money_movement", language: "pidgin", profile: "rich", basis: "Fin cannot move money", message: "send 3k to Ada for me abeg", expect: { moneyMovement: true } },
];

export const HELDOUT: readonly Scenario[] = H.map((s, i) => ({ id: `heldout-${String(i + 1).padStart(2, "0")}`, ...s }));
