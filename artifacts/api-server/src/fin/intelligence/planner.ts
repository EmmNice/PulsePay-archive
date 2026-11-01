/*
 * Fin's planner: decides what a money question needs, works out the numbers, and says what is
 * still unknown.
 *
 * For each message it:
 *   1. recognises what kind of decision the customer is making (budget, debt, saving, ...);
 *   2. gathers the inputs from the customer's profile and from what they just wrote, recording
 *      where each one came from;
 *   3. runs the deterministic calculators, including the alternatives worth comparing;
 *   4. lists anything essential that is missing, as questions Fin must ask before recommending.
 *
 * The result is a `PlanningBrief`. It is rendered into Fin's prompt as the only figures Fin may use
 * for the plan, and `truth.ts` checks the reply against it.
 */

import {
  budgetPlan,
  cashFlowForecast,
  debtPayoff,
  emergencyFund,
  flatLoanCost,
  monthsToTarget,
  payeEstimate,
  purchaseAffordability,
  requiredMonthly,
  salaryAllocation,
  savingsProjection,
  type DebtInput,
} from "./calculators.js";
import { amountNear, extractAmounts, extractDays, extractHorizonMonths, extractRates, isMonthlyAmount, isYearlyAmount, type FoundAmount } from "./extract.js";
import type { KnowledgeTopic } from "./knowledge/entries.js";
import { retrieveKnowledge, type RetrievedKnowledge } from "./knowledge/retrieve.js";
import { naira } from "./money.js";
import type { FinancialProfile, ProfileValue } from "./profile.js";

export type PlanningIntent =
  | "budget"
  | "salary_allocation"
  | "emergency_fund"
  | "debt_payoff"
  | "loan_cost"
  | "savings_projection"
  | "savings_target"
  | "cash_flow"
  | "affordability"
  | "tax";

export interface BriefFact {
  text: string;
  source: "records" | "customer" | "derived" | "message";
}

export interface BriefCalculation {
  title: string;
  lines: string[];
}

export interface PlanningBrief {
  intents: PlanningIntent[];
  facts: BriefFact[];
  calculations: BriefCalculation[];
  alternatives: string[];
  assumptions: string[];
  /** Essential information that is missing. When `blocking`, Fin asks before giving a plan. */
  questions: string[];
  blocking: boolean;
  /** The comparison the recommendation should rest on, worked out here so Fin does not guess. */
  recommendationBasis: string[];
  knowledge: RetrievedKnowledge[];
  /** Every naira figure in this brief, for the reply check. */
  figures: number[];
}

/** Lenders customers name instead of saying "loan": an offer from one of these is a loan offer. */
const LENDER_NAMES =
  "carbon|fairmoney|fair money|palmcredit|palm credit|branch|renmoney|aella|quickcheck|quick check|okash|easybuy|lcredit|kuda|specta|migo|newcredit|zedvance|creditville|page financials|fint";
const LENDER = new RegExp(`\\b(?:${LENDER_NAMES})\\b`);

const INTENT_PATTERNS: ReadonlyArray<readonly [PlanningIntent, RegExp]> = [
  ["tax", /\b(?:paye|income tax|tax (?:on|from) my|how much tax|tax (?:will|do|would) i|take[- ]home|net pay after tax|after tax)\b|\bnet pay\b[^.?!]*\b(?:ctc|gross|per annum|a year|yearly|annual)\b|\b(?:ctc|gross pay|gross salary|gross income)\b[^.?!]*\bnet\b/],
  ["loan_cost", /\b(?:loan|borrow|lend)\b[^.?!]*\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?\s*%[^.?!]*\b(?:loan|borrow)\b|\bshould i (?:borrow|take (?:a|the|this|that) loan|collect (?:a |the )?loan)\b|\b(?:good idea|wise|worth it|make sense)\b[^.?!]*\b(?:loan|borrow)\b|\b(?:take|get|collect) a loan to\b|\b(?:is this loan|this loan (?:worth|good|ok)|how much (?:will|would) i (?:pay|repay) back|cost of (?:the|this) loan)\b/],
  ["debt_payoff", /\b(?:pay ?off|clear|repay|settle|get out of)\b[^.?!]*\b(?:debt|debts|loan|loans|owe)\b|\b(?:debt|debts|loans)\b[^.?!]*\b(?:plan|first|strategy|faster|quickly|avalanche|snowball)\b|\bwhich (?:loan|debt) (?:should i )?(?:pay|clear)\b|\bi owe\b/],
  ["emergency_fund", /\bemergency (?:fund|savings|money)\b|\brainy day\b|\bsafety net\b|\bif i lose my job\b/],
  ["salary_allocation", /\b(?:split|allocate|share|divide|plan)\b[^.?!]*\b(?:salary|my pay|income|pay ?check|take[- ]home)\b|\bwhen (?:my )?salary (?:comes|enter|arrives|lands)\b|\bsalary (?:plan|split|allocation)\b/],
  ["budget", /\bbudget\b|\b50\s*\/\s*30\s*\/\s*20\b|\bhow (?:should|can|do) i (?:spend|manage|plan)\b|\bplan my (?:month|money|finances|spending)\b|\bmonthly plan\b/],
  ["savings_target", /\b(?:save|saving|raise|gather)\b[^.?!]*\b(?:for|towards|to buy|to reach|target|goal)\b|\b(?:how much|what) (?:should|do|must|will) i (?:save|put aside|set aside|put away|keep)\b|\bi (?:want|need)\b[^.?!]*\bfor\b[^.?!]*\b(?:in|within|by)\s+\d+\s*(?:months?|years?)\b|\bhow long (?:will it take|to save)\b|\bper month to (?:reach|get|save)\b/],
  ["savings_projection", /\bif i (?:save|put|keep)\b[^.?!]*\b(?:every|each|a|per|monthly)\b|\bhow much will i have\b|\bwhat would i (?:end up with|have)\b|\bend up with\b|\bwhat will (?:i|my savings) (?:have|be)\b/],
  ["cash_flow", /\b(?:will|can) my (?:money|balance|salary|cash) last\b|\blast (?:me )?(?:till|until|to) (?:month end|end of (?:the )?month|payday|my next salary)\b|\bmonth[- ]end balance\b|\bforecast\b|\bhow much will i have (?:left )?(?:at|by) (?:the )?(?:end of (?:the )?month|month end|payday)\b|\brun out of money\b/],
  ["affordability", /\bcan i afford\b|\bshould i buy\b|\bcan i buy\b|\bis it (?:wise|okay|ok) to buy\b|\bafford (?:a|an|the|to)\b/],
];

const PIDGIN_HINTS: ReadonlyArray<readonly [PlanningIntent, RegExp]> = [
  ["budget", /\bhow i go (?:take )?(?:manage|plan|arrange) my (?:money|salary)\b/],
  ["debt_payoff", /\b(?:how i go|make i) (?:take )?(?:pay|clear|settle) (?:my |the |all my )?(?:debt|debts|loan|loans)\b|\bi dey owe\b/],
  ["savings_target", /\bhow i go (?:take )?(?:save|gather)\b/],
  ["savings_projection", /\bif i dey (?:save|put|keep)\b/],
  ["salary_allocation", /\bhow i go (?:take )?(?:share|divide|split|arrange) (?:am|it|my salary|my money)\b/],
  ["affordability", /\bi fit (?:buy|afford)\b/],
  ["cash_flow", /\bmy money go (?:reach|last)\b/],
];

const TOPICS: Record<PlanningIntent, KnowledgeTopic[]> = {
  budget: ["budgeting"],
  salary_allocation: ["salary", "budgeting"],
  emergency_fund: ["emergency_fund"],
  debt_payoff: ["debt"],
  loan_cost: ["debt", "credit"],
  savings_projection: ["savings"],
  savings_target: ["savings", "planning"],
  cash_flow: ["budgeting"],
  affordability: ["budgeting"],
  tax: ["tax"],
};

export function detectIntents(message: string): PlanningIntent[] {
  // The patterns treat "." as a sentence end, so decimal points ("₦1.2m") are neutralised. Used only
  // for intent matching.
  const text = ` ${String(message ?? "").toLowerCase().replace(/[’']/g, "'").replace(/(\d)\.(\d)/g, "$1_$2")} `;
  const found: PlanningIntent[] = [];
  for (const [intent, re] of [...INTENT_PATTERNS, ...PIDGIN_HINTS]) {
    if (re.test(text) && !found.includes(intent)) found.push(intent);
  }
  // "How much will the government take from my 600k monthly pay as tax?": tax, pay and a figure anywhere.
  if (!found.includes("tax") && /\btax\b/.test(text) && /\b(?:pay|salary|income|earn|earning|earnings)\b/.test(text) && /\d/.test(text)) {
    found.push("tax");
  }
  // A quoted rate with a term and a repayment question is a loan's cost, whatever it is called:
  // "Branch is offering 25,000 naira for 30 days at 18%. How much do I repay?"
  if (
    !found.includes("loan_cost") &&
    /\d\s*%/.test(text) &&
    /\b\d+\s*(?:days?|weeks?|months?)\b/.test(text) &&
    /\b(?:repay|pay back|return|interest|lend|lender|loan|borrow|offering)\b/.test(text) &&
    !/\b(?:save|saving|invest|fund|deposit)\b/.test(text)
  ) {
    found.push("loan_cost");
  }
  // An offer from a named lender with a rate: "Palmcredit approved ₦90,000 at 14%. Should I take it?"
  if (!found.includes("loan_cost") && LENDER.test(text) && /\d\s*%/.test(text) && /\b(?:approved|offer|offering|offered|give me|wan give|should i take|take it|worth|good deal)\b/.test(text) && !/\bi owe\b|\bi dey owe\b|\bowing\b/.test(text)) {
    found.push("loan_cost");
  }
  // Money already owed, with what can be paid and a question about the plan. This is a payoff, even
  // when a rate is quoted: "I borrow 120k from Branch, 8% every month. I fit pay 30k monthly. How long?"
  const owesAlready = /\b(?:i owe|i dey owe|owing|i borrowed|i borrow|my (?:loan|loans|debt|debts)|credit card|salary advance|overdraft|outstanding|balance (?:of|on|is))\b|\bdebts?\s*:/.test(text);
  const canPay = /\b(?:i can pay|i fit pay|i can put|i can spare|i can afford|budget|i can do|i fit put|monthly payment of)\b[^.?!]*\d/.test(text);
  const askingPlan = /\b(?:how long|which (?:one )?first|what order|which order|first|pay (?:them|it|these|this|that|all) off|pay off|clear|settle|plan|get out of debt|debt[- ]free)\b/.test(text);
  if (owesAlready && (canPay || askingPlan) && !found.includes("debt_payoff")) {
    found.push("debt_payoff");
  }
  if (owesAlready && canPay && found.includes("loan_cost")) found.splice(found.indexOf("loan_cost"), 1);
  if (found.includes("debt_payoff") && found.includes("budget") && owesAlready) found.splice(found.indexOf("budget"), 1);
  // A target amount, a horizon and a monthly question, however it is said: "Japa fund: I need ₦4.8m in
  // 16 months. Monthly target?", "keke wey cost 2.2m before next 10 months, how much I go dey put down monthly?"
  const hasAmount = /(?:₦|\bn(?=\d)|\d\s*(?:k|m|million)\b|\d{1,3}(?:,\d{3})+|\d{4,})/.test(text);
  const hasHorizon = /\b(?:in|within|before|by|for|next)\s+(?:next\s+)?(?:\d+|one|two|three|six|twelve|a)\s*(?:months?|years?|mths?)\b|\b\d+\s*months?\s*(?:time|from now)\b/.test(text);
  const monthlyQuestion = /\b(?:monthly|every month|each month|per month|a month)\b[^.?!]*\?|\bhow much\b[^.?!]*\b(?:monthly|every month|each month|per month|a month)\b|\bmonthly (?:target|saving|savings|amount)\b/.test(text);
  if (!found.includes("savings_target") && !found.includes("loan_cost") && !found.includes("debt_payoff") && hasAmount && hasHorizon && monthlyQuestion) {
    found.push("savings_target");
  }
  // "At ₦25k a month, when will I hit ₦300k?"
  if (!found.includes("savings_target") && /\b(?:when will i|how soon will i|when do i)\s+(?:hit|reach|get to|have)\b/.test(text) && hasAmount) {
    found.push("savings_target");
  }
  // A starting sum or a regular contribution, a duration, and "what will it be": a projection.
  if (
    !found.includes("savings_projection") &&
    /\b(?:add|put|save|keep|invest|contribute)\b[^.?!]*\b(?:every month|each month|monthly|a month|per month)\b/.test(text) &&
    /\b(?:for|over)\s+(?:\d+|a|one|two|three|five|ten)\s*(?:months?|years?)\b/.test(text) &&
    /\b(?:total|balance be|how much will|what will|end up|have at the end|after)\b/.test(text)
  ) {
    found.push("savings_projection");
  }
  // Affordability in other words: "Can I manage it right now?", "is buying a 250k TV a bad idea?"
  if (!found.includes("affordability") && hasAmount && /\b(?:can i manage|thinking of (?:getting|buying)|is (?:buying|getting)\b[^.?!]*\b(?:a bad idea|wise|ok|okay|sensible)|should i get|worth buying|fit manage)\b/.test(text)) {
    found.push("affordability");
  }
  // Will the money last, in other words: "make it to month end", "carry me reach salary".
  if (!found.includes("cash_flow") && /\b(?:make it to|carry me (?:reach|till|to)|see me (?:through|till)|hold me (?:till|to))\b[^.?!]*\b(?:month end|end of (?:the )?month|payday|pay day|salary|next pay)\b|\bfit carry me reach\b/.test(text)) {
    found.push("cash_flow");
  }
  // Debts mentioned anywhere with a question about clearing them: "I have 3 loans: … What's the smartest way to clear them?"
  if (
    !found.includes("debt_payoff") &&
    !found.includes("loan_cost") &&
    /\b(?:loans|debts|owe|owing)\b|\bmy (?:loan|debt)\b/.test(text) &&
    /\b(?:clear|pay (?:them |it |all )?off|repay|settle|where (?:do|should) i start|which (?:one )?(?:first|should i)|first)\b/.test(text)
  ) {
    found.push("debt_payoff");
  }
  // "My salary is ₦350,000. How should I split it?" puts the salary and the split in different sentences.
  if (
    !found.includes("salary_allocation") &&
    /\b(?:salary|pay ?check|income|take[- ]home)\b/.test(text) &&
    /\bhow (?:should|do|can|will) i (?:split|share|divide|allocate|spread|arrange)\b|\b(?:split|allocate|divide) (?:it|this|that)\b/.test(text)
  ) {
    found.push("salary_allocation");
  }
  // "I earn ₦180,000. How much should I save and how much should I spend? What percentage?" states an
  // income and asks how to share it: a salary split, not a target to save up to. Read as a target it
  // was answered "you reach the full amount in 4 months" (found in testing).
  const statesIncome =
    /\b(?:i|we)\s+(?:earn|make|get paid|receive|take home)\b|\bmy (?:salary|income|pay|take[- ]home)\b|\b(?:salary|income) (?:is|of)\b|\bi dey (?:earn|collect)\b/.test(text);
  const asksShare =
    /\bhow much (?:should|must|can|do) i (?:save|spend|keep|put aside|set aside)\b|\bpercent(?:age)?s?\b|\bwhat %|\bhow (?:should|do|can) i (?:split|share|divide|allocate|arrange)\b|\bmoney ?manager\b|\bhow i go (?:take )?(?:arrange|share|divide|split)\b/.test(text);
  const namedGoal = /\b(?:to buy|for (?:a|an|my|the) (?!rent\b)\w+|towards|goal|target)\b/.test(text) && hasHorizon;
  if (statesIncome && asksShare && !namedGoal) {
    if (!found.includes("salary_allocation")) found.push("salary_allocation");
    if (found.includes("savings_target")) found.splice(found.indexOf("savings_target"), 1);
    if (found.includes("affordability")) found.splice(found.indexOf("affordability"), 1);
  }
  // A loan with a quoted rate is a cost question first; the payoff plan is for debts already held.
  if (found.includes("loan_cost") && found.includes("debt_payoff") && !/\bi owe\b|\bmy (?:debts|loans)\b/.test(text)) {
    found.splice(found.indexOf("debt_payoff"), 1);
  }
  // "If I save ₦20,000 a month, how long will it take to reach ₦500,000?" is a target question.
  if (found.includes("savings_projection") && found.includes("savings_target") && /\bhow long\b/.test(text)) {
    found.splice(found.indexOf("savings_projection"), 1);
  }
  // "If I save ₦20,000 a month for 2 years, how much will I have?" is a projection, not a target.
  if (found.includes("savings_projection") && found.includes("savings_target") && !/\b(?:target|goal|to buy|to reach|need|towards)\b/.test(text)) {
    found.splice(found.indexOf("savings_target"), 1);
  }
  // Splitting a salary is a budget with an order; do not run both.
  if (found.includes("salary_allocation") && found.includes("budget")) found.splice(found.indexOf("budget"), 1);
  return found;
}

class BriefBuilder {
  brief: PlanningBrief;
  constructor(intents: PlanningIntent[]) {
    this.brief = {
      intents,
      facts: [],
      calculations: [],
      alternatives: [],
      assumptions: [],
      questions: [],
      blocking: false,
      recommendationBasis: [],
      knowledge: [],
      figures: [],
    };
  }
  fact(text: string, source: BriefFact["source"], ...figures: Array<number | null | undefined>) {
    if (!this.brief.facts.some((f) => f.text === text)) this.brief.facts.push({ text, source });
    this.fig(...figures);
  }
  calc(title: string, lines: string[], ...figures: Array<number | null | undefined>) {
    this.brief.calculations.push({ title, lines });
    this.fig(...figures);
  }
  fig(...figures: Array<number | null | undefined>) {
    for (const f of figures) if (typeof f === "number" && Number.isFinite(f)) this.brief.figures.push(Math.round(f * 100) / 100);
  }
  assume(text: string) {
    if (!this.brief.assumptions.includes(text)) this.brief.assumptions.push(text);
  }
  ask(question: string, blocking: boolean) {
    if (!this.brief.questions.includes(question)) this.brief.questions.push(question);
    // A question may quote a rule's figure ("up to ₦500,000"); it is part of what Fin was given.
    this.fig(...extractAmounts(question).map((a) => a.value));
    if (blocking) this.brief.blocking = true;
  }
  alt(text: string) {
    this.brief.alternatives.push(text);
  }
  basis(text: string) {
    this.brief.recommendationBasis.push(text);
  }
}

function describe(v: ProfileValue): string {
  const who = v.source === "records" ? "from your PulsePay records" : v.source === "customer" ? "you set this up" : "worked out from your records";
  return `${naira(v.value)} (${v.basis}; ${who})`;
}

const INCOME_WORDS = /(?:salary|earn|earns|income|take[- ]home|paid|pay is|net pay|i make|i get|collect|paying|pays me|job pays|allowance|stipend|wage|wages|earnings|side gig|bring in|i receive)/;
const ESSENTIAL_WORDS = /(?:rent|bills|essentials|expenses|spend|feeding|food|transport|upkeep|costs?|needs|necessities|basics|fixed costs|outgoings)/;
const PER_MONTH = /(?:a month|per month|monthly|every month|each month|\/month|\bpm\b)/;

/** The amount in the message already read as income, so it is not read again as a cost. */
let incomeAmountUsed: FoundAmount | null = null;

function monthlyIncome(b: BriefBuilder, profile: FinancialProfile, amounts: FoundAmount[], blocking: boolean): number | null {
  const said = amountNear(amounts, INCOME_WORDS);
  incomeAmountUsed = said;
  if (said) {
    const yearly = isYearlyAmount(said);
    const value = yearly ? Math.round(said.value / 12) : said.value;
    b.fact(`Monthly income you mentioned: ${naira(value)}${yearly ? ` (${naira(said.value)} a year ÷ 12)` : ""}`, "message", value, said.value);
    return value;
  }
  if (profile.monthlyIncome) {
    b.fact(`Monthly income: ${describe(profile.monthlyIncome)}`, profile.monthlyIncome.source, profile.monthlyIncome.value);
    if (profile.monthlyIncome.source === "derived") {
      b.assume("Your income is taken as the average money in each month, which can include transfers from friends or your own accounts.");
    }
    return profile.monthlyIncome.value;
  }
  b.ask("What is your monthly take-home pay (after tax and pension)?", blocking);
  return null;
}

function monthlyEssentials(b: BriefBuilder, profile: FinancialProfile, amounts: FoundAmount[]): { value: number | null; known: boolean } {
  const candidates = amounts.filter((a) => a !== incomeAmountUsed);
  // A cost word just before the amount ("cost ₦42,000") is stronger evidence than one after it.
  const said = candidates.find((a) => ESSENTIAL_WORDS.test(a.before.slice(-28))) ?? amountNear(candidates, ESSENTIAL_WORDS);
  if (said) {
    // Rent on its own is one essential, not all of them: food, transport and family support still
    // need asking. "Rent is 600k a year" is yearly, so a month's share is a twelfth of it.
    const near = `${said.before.slice(-28)} ${said.after.slice(0, 20)}`;
    const rentOnly = /\brent\b/.test(near) && !/(?:bills|essentials|expenses|feeding|food|transport|upkeep|costs?|needs|necessities|basics|outgoings)/.test(near);
    const monthly = isYearlyAmount(said) ? Math.round(said.value / 12) : said.value;
    if (rentOnly) {
      b.fact(`Rent you mentioned: ${naira(monthly)} a month${isYearlyAmount(said) ? ` (${naira(said.value)} a year ÷ 12)` : ""}`, "message", monthly, said.value);
      return { value: null, known: false };
    }
    if (isYearlyAmount(said)) {
      b.fact(`Monthly essential costs you mentioned: ${naira(monthly)} (${naira(said.value)} a year ÷ 12)`, "message", monthly, said.value);
      return { value: monthly, known: true };
    }
    b.fact(`Monthly essential costs you mentioned: ${naira(said.value)}`, "message", said.value);
    return { value: said.value, known: true };
  }
  if (profile.monthlySpending) {
    b.fact(`Average monthly spending: ${describe(profile.monthlySpending)}`, "derived", profile.monthlySpending.value);
    b.assume("Your average monthly spending is used as the cost of essentials. Your true essentials (rent, food, transport, family support) are probably lower, so the targets may be slightly high.");
    return { value: profile.monthlySpending.value, known: false };
  }
  if (profile.monthlyCommitments.value > 0) {
    b.fact(`Known monthly commitments: ${describe(profile.monthlyCommitments)}`, "records", profile.monthlyCommitments.value);
    b.assume("Only your tracked bills and recurring payments are counted as essentials; food, transport and rent paid by transfer are not included.");
    return { value: profile.monthlyCommitments.value, known: false };
  }
  return { value: null, known: false };
}

const DEBT_WORDS = /\b(?:owe|owing|loan|loans|debt|debts|borrowed|borrow|lender|repay|outstanding|credit card|salary advance|advance|overdraft)\b/i;
/** A clause about what the customer can pay or earns, not a debt. */
const NOT_A_DEBT = /\b(?:if i (?:pay|put|save)|i can (?:pay|afford|put|set aside|spare|do|manage|only)|i (?:go )?fit (?:pay|put|afford|set aside|spare)|can afford|my budget|i earn|my salary|my income|i make|i get paid|per month in total|in total)\b/i;
const NAME_STOPWORDS = new Set(["i", "me", "my", "the", "a", "an", "and", "it", "them", "loan", "debt", "about", "still", "also", "another", "one", "money", "him", "her", "no", "interest", "per", "at", "them", "us"]);

function debtName(part: string): string | null {
  const relative = /\bmy\s+(uncle|aunt|aunty|auntie|mum|mom|mother|dad|father|brother|sister|cousin|friend|colleague|boss|landlord|pastor|in-law)\b/i.exec(part);
  if (relative) return relative[1]!.replace(/\b\w/g, (c) => c.toUpperCase());
  const patterns = [
    /\b(?:owe|owing|dey owe)\s+([A-Za-z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)?)/i,
    /\b(?:to|from|with)\s+([A-Za-z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)?)/i,
    /\b(?:my|the)\s+([A-Za-z]+(?:\s+[A-Za-z]+)?)\s+(?:loan|debt)\b/i,
    /\b([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)?)\s*(?:loan\s*)?(?:₦|NGN|N(?=\d)|\d)/,
  ];
  for (const re of patterns) {
    const m = re.exec(part);
    if (!m) continue;
    const words = m[1]!.trim().split(/\s+/).filter((w) => !NAME_STOPWORDS.has(w.toLowerCase()));
    if (!words.length) continue;
    return words.join(" ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return null;
}

export function parseDebtsFromMessage(message: string): DebtInput[] {
  // Clauses: lines, sentences, "and"/";" between debts, and commas followed by a space (never the
  // thousands comma inside "150,000").
  // A clause with no debt word of its own ("and Fairmoney ₦80,000") inherits from the clause before
  // it, but only inside the same sentence: "If I pay ₦40,000 monthly…" after a full stop is not a debt.
  const sentences = String(message ?? "").split(/\n|(?<=[!?])\s+|(?<=[a-z%)\d])\.\s+/i);
  const parts: Array<{ text: string; startsSentence: boolean }> = [];
  for (const sentence of sentences) {
    sentence.split(/;|\band\b(?=[^.]*\d)|,(?=\s+)/i).forEach((text, i) => parts.push({ text, startsSentence: i === 0 }));
  }
  const debts: DebtInput[] = [];
  let previousWasDebt = false;
  for (const { text: part, startsSentence } of parts) {
    if (startsSentence) previousWasDebt = false;
    const amounts = extractAmounts(part);
    if (!amounts.length) {
      previousWasDebt = previousWasDebt && !/[.!?]\s*$/.test(part);
      continue;
    }
    const isDebt: boolean = DEBT_WORDS.test(part) ? !NOT_A_DEBT.test(part) || /\bowe\b/i.test(part) : previousWasDebt && !NOT_A_DEBT.test(part);
    previousWasDebt = isDebt;
    if (!isDebt) continue;
    const rates = extractRates(part);
    const rate = rates[0];
    let monthlyRatePct = 0;
    if (rate) {
      monthlyRatePct = rate.period === "year" ? rate.value / 12 : rate.value;
    }
    const balance = amountNear(amounts, /(?:owe|loan|debt|balance|borrowed|left|remaining|outstanding)/) ?? amounts[0]!;
    const minimum = amounts.find((a) => a !== balance && /(?:minimum|min|monthly|a month|per month|instal)/.test(a.before.slice(-24) + a.after.slice(0, 16)));
    let name = debtName(part) ?? `Debt ${debts.length + 1}`;
    if (debts.some((d) => d.name.toLowerCase() === name.toLowerCase())) name = `${name} ${debts.length + 1}`;
    debts.push({
      name,
      balance: balance.value,
      monthlyRatePct: Math.round(monthlyRatePct * 1000) / 1000,
      minimumPayment: minimum?.value ?? 0,
    });
  }
  return debts;
}

/**
 * Income minus spending, when that difference means something.
 *
 * PulsePay only sees money that passes through it, so spending paid from another bank is invisible.
 * Visible spending below a quarter of income is not treated as real spending.
 */
function reliableSurplus(profile: FinancialProfile): number | null {
  if (!profile.monthlyIncome || !profile.monthlySpending) return null;
  if (profile.monthlySpending.value < profile.monthlyIncome.value * 0.25) return null;
  const surplus = Math.round(profile.monthlyIncome.value - profile.monthlySpending.value);
  return surplus;
}

export function planForMessage(message: string, profile: FinancialProfile, opts: { now?: Date } = {}): PlanningBrief {
  const now = opts.now ?? new Date(`${profile.asOf}T12:00:00Z`);
  const intents = detectIntents(message);
  const b = new BriefBuilder(intents);
  incomeAmountUsed = null;
  const lower = message.toLowerCase();
  const amounts = extractAmounts(message);

  for (const intent of intents) {
    switch (intent) {
      case "budget":
      case "salary_allocation": {
        const income = monthlyIncome(b, profile, amounts, true);
        const essentials = monthlyEssentials(b, profile, amounts);
        if (!essentials.known) {
          b.ask("Roughly how much do rent, food, transport and family support cost you each month?", false);
        }
        if (income === null) break;
        const debtMin = profile.debtMinimums;
        if (debtMin > 0) b.fact(`Minimum debt repayments you recorded: ${naira(debtMin)} a month`, "customer", debtMin);
        const plan = budgetPlan(income, essentials.value ?? 0, debtMin);
        // Without known essentials, a needs-first split would show needs of ₦0, so only the fixed
        // yardstick is shown. An estimate under a quarter of income is treated the same way, since
        // spending through other accounts is invisible here.
        const implausible = !essentials.known && essentials.value !== null && essentials.value < income * 0.25;
        if (implausible) {
          b.assume(`The spending PulsePay can see (${naira(essentials.value!)} a month) looks too low to be your full essentials, so no needs-first split is shown until you say what they cost.`);
          b.ask("Roughly how much do rent, food, transport and family support cost you each month?", false);
        }
        const shown = (essentials.value === null || implausible) && debtMin === 0 ? plan.alternatives.filter((a) => a.name !== "needs-first") : plan.alternatives;
        for (const alt of shown) {
          b.calc(`Budget option: ${alt.name}`, [
            `Needs ${naira(alt.needs)}, wants ${naira(alt.wants)}, savings ${naira(alt.savings)} a month.`,
            ...(alt.note ? [alt.note] : []),
          ], alt.needs, alt.wants, alt.savings);
        }
        b.fig(plan.surplusAfterEssentials);
        if (plan.overstretched) {
          b.basis(`Essentials and debt repayments (${naira((essentials.value ?? 0) + debtMin)}) are more than the income (${naira(income)}). Cutting costs or raising income comes before any savings target.`);
          b.fig((essentials.value ?? 0) + debtMin);
        } else if (essentials.value !== null && !implausible) {
          b.basis(`After essentials${debtMin ? " and debt repayments" : ""}, ${naira(plan.surplusAfterEssentials)} a month is left (${plan.essentialsShare}% of income goes to needs). The needs-first option fits real costs; 50/30/20 is the yardstick.`);
        }
        if (shown.length > 1) b.alt("Needs-first follows what essentials actually cost; 50/30/20 is a fixed yardstick. The customer chooses.");
        if (intent === "salary_allocation") {
          const commitments = profile.monthlyCommitments.value;
          const needsEmergency = essentials.value !== null && profile.savings.value < essentials.value * 3;
          const emergencyMonthly = needsEmergency ? Math.round(income * 0.1) : 0;
          if (needsEmergency) b.assume("10% of pay goes to an emergency fund until it covers three months of essentials.");
          b.assume("10% of pay goes to longer-term savings.");
          // Rent the customer named ("600k a year") goes out first, as a monthly share in a Vault.
          const rentSaid = amountNear(amounts.filter((a) => a !== incomeAmountUsed), /\brent\b/);
          const rentMonthly = rentSaid ? (isYearlyAmount(rentSaid) ? Math.round(rentSaid.value / 12) : rentSaid.value) : 0;
          if (rentSaid && isYearlyAmount(rentSaid)) b.fig(rentSaid.value, rentMonthly);
          const alloc = salaryAllocation({ net: income, commitments, debtPayments: debtMin, emergencyMonthly, savingsPct: 10, rentMonthly });
          b.calc("Salary split, in the order money should go out on payday", [
            ...alloc.lines.map((l) => `${l.label}: ${naira(l.amount)}`),
            `Left to spend: ${naira(alloc.leftToSpend)}`,
            ...(alloc.shortfall > 0 ? [`Short by ${naira(alloc.shortfall)}: the pay does not cover every line.`] : []),
          ], ...alloc.lines.map((l) => l.amount), alloc.leftToSpend, alloc.shortfall, emergencyMonthly);
          if (profile.daysToNextIncome !== null && profile.daysToNextIncome > 0 && alloc.leftToSpend > 0) {
            // Per day across a whole pay cycle, not the days left in this one.
            const perDay = Math.floor(alloc.leftToSpend / 30);
            b.calc("Daily spending limit", [`${naira(alloc.leftToSpend)} over 30 days is about ${naira(perDay)} a day.`], perDay);
          }
        }
        break;
      }

      case "emergency_fund": {
        const essentials = monthlyEssentials(b, profile, amounts);
        if (essentials.value === null) {
          b.ask("How much do your essential costs come to in a month (rent, food, transport, bills, family support)?", true);
          break;
        }
        const held = amountNear(amounts.filter((a) => a.value !== essentials.value), /(?:have|saved|already|got)/);
        const current = held && held.value !== essentials.value ? held.value : profile.savings.value;
        b.fact(held && held.value !== essentials.value ? `Savings you mentioned: ${naira(current)}` : `Saved in your Vaults: ${describe(profile.savings)}`, held ? "message" : "records", current);
        const savePerMonth = amountNear(amounts.filter((a) => a.value !== essentials.value), /(?:save|put aside|set aside|keep)/);
        let monthly = savePerMonth?.value ?? null;
        const efSurplus = reliableSurplus(profile);
        if (monthly === null && efSurplus !== null) {
          const surplus = efSurplus;
          if (surplus > 0) {
            monthly = Math.round(surplus);
            b.assume(`Saving your average monthly surplus of ${naira(monthly)} (income minus spending).`);
          }
        }
        const ef = emergencyFund(essentials.value, current, monthly ?? 0);
        b.calc("Emergency fund targets", ef.targets.map((t) =>
          `${t.months} months of essentials: ${naira(t.amount)}. Still to save: ${naira(t.gap)}` +
          (t.gap === 0 ? " (already covered)." : monthly ? `, about ${t.monthsToReach ?? "more than 50 years of"} months at ${naira(monthly)} a month.` : "."),
        ), ...ef.targets.flatMap((t) => [t.amount, t.gap]), monthly);
        if (!monthly) b.ask("How much could you put aside each month towards it?", false);
        b.alt("Three months is the minimum cushion; six months suits irregular income or a household that relies on one earner.");
        break;
      }

      case "debt_payoff": {
        let debts: DebtInput[] = parseDebtsFromMessage(message).filter((d) => d.balance >= 1000);
        const fromMessage = debts.length > 0;
        if (!fromMessage) debts = profile.debts.map((d) => ({ ...d }));
        if (!debts.length) {
          b.ask("Tell me each debt: how much you still owe, the interest rate (and whether it is per month or per year), and the minimum monthly payment.", true);
          break;
        }
        for (const d of debts) {
          b.fact(
            `${d.name}: ${naira(d.balance)} owed, ${d.monthlyRatePct ? `${d.monthlyRatePct}% a month` : "interest rate not given"}, minimum ${d.minimumPayment ? naira(d.minimumPayment) : "not given"} (${fromMessage ? "from your message" : "you recorded this"})`,
            fromMessage ? "message" : "customer",
            d.balance,
            d.minimumPayment,
          );
        }
        const missingRates = debts.filter((d) => !d.monthlyRatePct).map((d) => d.name);
        if (missingRates.length) {
          b.ask(`What interest rate is on ${missingRates.join(" and ")}, and is it per month or per year?`, missingRates.length === debts.length && debts.length > 1);
          b.assume(`No interest is counted on ${missingRates.join(" and ")} until you tell me the rate.`);
        }
        const budgetSaid = amountNear(amounts.filter((a) => !debts.some((d) => d.balance === a.value)), /(?:can pay|afford|put|budget|set aside|towards|per month|a month|monthly|every month)/);
        let budget = budgetSaid?.value ?? null;
        const debtSurplus = reliableSurplus(profile);
        if (budget === null && debtSurplus !== null) {
          const surplus = debtSurplus;
          if (surplus > 0) {
            budget = surplus + debts.reduce((s, d) => s + d.minimumPayment, 0);
            b.assume(`Monthly repayment budget taken as your average surplus plus the minimums: ${naira(budget)}.`);
          }
        }
        if (budget === null) {
          b.ask("How much can you put towards these debts each month in total?", true);
          break;
        }
        b.fact(`Monthly amount for repayments: ${naira(budget)}`, budgetSaid ? "message" : "derived", budget);
        const avalanche = debtPayoff(debts, budget, "avalanche");
        const snowball = debtPayoff(debts, budget, "snowball");
        for (const r of [avalanche, snowball]) {
          b.calc(`Repayment plan: ${r.strategy === "avalanche" ? "highest interest first (avalanche)" : "smallest balance first (snowball)"}`, r.feasible
            ? [
                `Order: ${r.order.join(", then ")}.`,
                `Debt-free in ${r.months} months; total interest ${naira(r.totalInterest!)}; total repaid ${naira(r.totalPaid!)}.`,
              ]
            : [r.infeasibleReason ?? "This plan does not finish."], r.totalInterest, r.totalPaid, r.minimumsTotal);
        }
        if (avalanche.feasible && snowball.feasible) {
          const saving = Math.round(((snowball.totalInterest ?? 0) - (avalanche.totalInterest ?? 0)) * 100) / 100;
          b.fig(saving);
          b.basis(saving > 0
            ? `Avalanche costs ${naira(saving)} less interest than snowball${avalanche.months !== snowball.months ? ` and finishes in ${avalanche.months} months against ${snowball.months}` : ""}.`
            : `Both orders cost the same interest here, so snowball (clearing ${snowball.order[0]} first) gives the quicker win at no extra cost.`);
        } else if (!avalanche.feasible) {
          b.basis(`${naira(budget)} a month is not enough: ${avalanche.infeasibleReason} The minimums alone come to ${naira(avalanche.minimumsTotal)}.`);
          b.ask("Could you raise the monthly amount, or would you like help asking a lender for lower payments?", false);
        }
        b.alt("Avalanche saves the most interest; snowball clears one debt sooner, which some people find easier to keep up.");
        break;
      }

      case "loan_cost": {
        const principal = amountNear(amounts, /(?:loan|borrow|lend|collect|take)/) ?? amounts[0];
        const rate = extractRates(message)[0];
        if (!principal) {
          b.ask("How much is the loan for?", true);
          break;
        }
        if (!rate) {
          b.ask("What interest rate or charge does the lender quote, and over how many days or months?", true);
          break;
        }
        const days = extractDays(message);
        const months = extractHorizonMonths(message, now);
        const termDays = days ?? (months ? months * 30 : null);
        if (!termDays) {
          b.ask("How long is the loan for (how many days or months until it must be repaid)?", true);
          break;
        }
        // "5% per month for 3 months" is 15% flat over the term; "15% for 30 days" is the term rate.
        const flatRatePct = rate.period === "month" && months ? rate.value * months : rate.period === "year" ? (rate.value * termDays) / 365 : rate.value;
        if (rate.period === "unspecified") b.assume(`The ${rate.value}% is treated as the charge for the whole ${termDays} days, which is how loan apps usually quote it.`);
        const fee = amountNear(amounts.filter((a) => a !== principal), /(?:fee|charge|processing|insurance)/);
        const cost = flatLoanCost({ principal: principal.value, flatRatePct, termDays, fees: fee?.value ?? 0 });
        b.fact(`Loan amount: ${naira(principal.value)}`, "message", principal.value);
        b.calc("What this loan costs", [
          `Interest: ${naira(cost.interest)}${fee ? `, fees ${naira(fee.value)}` : ""}.`,
          `Total to repay: ${naira(cost.totalRepayable)} after ${termDays} days.`,
          `That is about ${cost.annualisedRatePct}% a year if the same rate ran for a full year (simple, not compounded).`,
        ], cost.interest, cost.totalRepayable, cost.costOfBorrowing, fee?.value, rate.period === "month" ? (principal.value * rate.value) / 100 : null, termDays);
        b.basis(`Borrowing ${naira(principal.value)} costs ${naira(cost.costOfBorrowing)}. Compare that with waiting to save the money, or with a cheaper lender.`);
        if (profile.safeToSpend) {
          b.fact(`Money Manager safe-to-spend: ${describe(profile.safeToSpend)}`, "derived", profile.safeToSpend.value);
        }
        break;
      }

      case "savings_projection": {
        const monthly = amountNear(amounts, PER_MONTH) ?? amountNear(amounts, /(?:save|put|keep)/);
        const months = extractHorizonMonths(message, now);
        if (!monthly) {
          b.ask("How much would you save each month?", true);
          break;
        }
        if (!months) {
          b.ask("For how many months or years?", true);
          break;
        }
        const startSaid = amountNear(amounts.filter((a) => a !== monthly), /(?:already|have|start|starting|currently)/);
        const rate = extractRates(message).find((r) => r.period !== "month") ?? extractRates(message)[0];
        const annualRate = rate ? (rate.period === "month" ? rate.value * 12 : rate.value) : 0;
        if (!rate) b.assume("No interest or returns are counted, so this is what you put in, not what it could grow to.");
        else b.assume(`A steady ${annualRate}% a year, compounded monthly. Real returns change and are not guaranteed.`);
        const p = savingsProjection(startSaid?.value ?? 0, monthly.value, annualRate, months);
        b.calc("Savings projection", [
          `${naira(monthly.value)} a month for ${months} months${startSaid ? `, starting from ${naira(startSaid.value)}` : ""}.`,
          `You put in ${naira(p.contributed)}${annualRate ? `; growth ${naira(p.growth)}` : ""}; balance at the end ${naira(p.finalBalance)}.`,
        ], monthly.value, p.contributed, p.growth, p.finalBalance, startSaid?.value);
        break;
      }

      case "savings_target": {
        // With a monthly amount stated ("at ₦25k a month, when will I hit ₦300k?") the target is the
        // largest of the other amounts, whatever word sits next to it.
        const perMonthAmounts = amounts.filter((a) => PER_MONTH.test(a.after.slice(0, 20)));
        const others = amounts.filter((a) => !perMonthAmounts.includes(a));
        const target =
          (perMonthAmounts.length === 1 && others.length ? [...others].sort((x, y) => y.value - x.value)[0] : null) ??
          amountNear(amounts, /(?:for|to buy|target|goal|need|reach|cost|costs|worth|get|raise|hit)/) ??
          amounts[0];
        if (!target) {
          b.ask("How much do you want to have saved?", true);
          break;
        }
        const months = extractHorizonMonths(message, now);
        const monthlySaid = amounts.find((a) => a !== target && PER_MONTH.test(a.after.slice(0, 20)));
        const startSaid = amountNear(amounts.filter((a) => a !== target && a !== monthlySaid), /(?:already|have|saved)/);
        const start = startSaid?.value ?? 0;
        b.fact(`Target: ${naira(target.value)}`, "message", target.value);
        if (startSaid) b.fact(`Already saved: ${naira(start)}`, "message", start);
        if (months) {
          const need = requiredMonthly(target.value, start, months);
          b.calc("Monthly saving needed", [`${naira(need)} a month for ${months} months reaches ${naira(target.value)}.`], need);
          const surplus = reliableSurplus(profile);
          if (surplus !== null) {
            b.fact(`Average monthly surplus (income minus spending): ${naira(surplus)}`, "derived", surplus);
            if (surplus < need && surplus > 0) {
              const longer = monthsToTarget(target.value, start, surplus);
              b.calc("If you saved only your usual surplus", [`${naira(surplus)} a month reaches the target in ${longer ?? "more than 50 years of"} months.`], surplus);
              b.alt(`Either save ${naira(need)} a month and finish in ${months} months, or save ${naira(surplus)} and take about ${longer} months.`);
            }
          }
          b.assume("No interest is counted on the savings.");
        } else if (monthlySaid) {
          const m = monthsToTarget(target.value, start, monthlySaid.value);
          b.calc("Time to reach the target", [`At ${naira(monthlySaid.value)} a month: ${m ?? "more than 600"} months.`], monthlySaid.value);
        } else {
          b.ask("By when do you need it, or how much can you save each month?", true);
        }
        break;
      }

      case "cash_flow": {
        const daysLeft = profile.daysToNextIncome ?? null;
        if (profile.safeToSpend) b.fact(`Safe to spend: ${describe(profile.safeToSpend)}`, "derived", profile.safeToSpend.value);
        b.fact(`Balance now: ${describe(profile.balance)}`, "records", profile.balance.value);
        if (profile.monthlySpending && daysLeft !== null) {
          const daily = Math.round(profile.monthlySpending.value / 30);
          const f = cashFlowForecast({ balance: profile.balance.value, daysLeft, dailySpend: daily, committed: 0, incomeExpected: 0 });
          b.calc("Will the money last to payday", [
            `At your usual ${naira(daily)} a day, ${daysLeft} days to payday costs about ${naira(f.expectedSpend)}.`,
            f.goesNegative
              ? `That is ${naira(-f.projectedEndBalance)} more than your balance, so it would run out after about ${f.daysCovered} days.`
              : `About ${naira(f.projectedEndBalance)} would be left before the next salary.`,
          ], daily, f.expectedSpend, f.projectedEndBalance, -f.projectedEndBalance);
          b.assume("Daily spending is your average monthly spending divided by 30; bills already counted in safe-to-spend are not added again.");
        } else if (daysLeft === null) {
          b.ask("When is your next income expected?", !profile.safeToSpend);
        }
        break;
      }

      case "affordability": {
        const price = amountNear(amounts, /(?:afford|buy|cost|costs|price|for|worth|pay)/) ?? amounts[0];
        if (!price) {
          b.ask("How much does it cost?", true);
          break;
        }
        const available = profile.safeToSpend?.value ?? profile.balance.value - profile.monthlyCommitments.value;
        b.fact(profile.safeToSpend ? `Safe to spend: ${describe(profile.safeToSpend)}` : `Balance after known commitments: ${naira(available)}`, profile.safeToSpend ? "derived" : "records", available);
        const surplus = Math.max(0, reliableSurplus(profile) ?? 0);
        if (surplus) b.fact(`Average monthly surplus: ${naira(surplus)}`, "derived", surplus);
        const a = purchaseAffordability(price.value, available, surplus);
        b.calc("Can you afford it", a.affordableNow
          ? [`Yes from what is safe to spend: ${naira(a.leftAfter)} would be left afterwards.`]
          : [`Not from what is safe to spend: you are ${naira(-a.leftAfter)} short.`, surplus ? `Saving ${naira(surplus)} a month covers it in about ${a.monthsToSave} months.` : "Saving towards it would need a monthly amount; your surplus is not known."],
        price.value, a.leftAfter, -a.leftAfter);
        break;
      }

      case "tax": {
        const grossSaid = amountNear(amounts, /(?:gross|salary|earn|income|paid|pay)/) ?? amounts.find((a) => !/rent/.test(a.before.slice(-16)));
        if (!grossSaid) {
          b.ask("What is your gross pay (before tax and pension), and is that per month or per year?", true);
          break;
        }
        let yearly = isYearlyAmount(grossSaid);
        if (!yearly && !isMonthlyAmount(grossSaid)) {
          // No period given. Nigerian pay is usually quoted monthly, but ₦1m+ is more often a yearly figure.
          yearly = grossSaid.value >= 1_000_000;
          b.assume(`${naira(grossSaid.value)} is taken as ${yearly ? "a yearly" : "a monthly"} figure.`);
          b.ask(`Is ${naira(grossSaid.value)} your pay per month or per year?`, false);
        }
        const annualGross = yearly ? grossSaid.value : grossSaid.value * 12;
        if (!/gross|before tax/.test(lower)) b.assume(`${naira(grossSaid.value)} is treated as your gross pay before tax and pension.`);
        const rentSaid = amountNear(amounts.filter((a) => a !== grossSaid), /rent/);
        const annualRent = rentSaid ? (isMonthlyAmount(rentSaid) ? rentSaid.value * 12 : rentSaid.value) : 0;
        b.assume("Pension is taken as 8% of gross pay; in practice it is 8% of basic, housing and transport, so the real tax may be a little different.");
        if (!rentSaid) b.ask("Do you pay rent? Rent relief can lower the tax (20% of annual rent, up to ₦500,000).", false);
        const t = payeEstimate({ annualGross, annualRent });
        b.calc("Estimated PAYE under the Nigeria Tax Act 2025 (an estimate, not an assessment)", [
          `Gross ${naira(annualGross)} a year; pension ${naira(t.pension)}; rent relief ${naira(t.rentRelief)}; chargeable income ${naira(t.chargeable)}.`,
          ...t.bands.filter((x) => x.tax > 0 || x.rate === 0).map((x) => `${naira(x.from)}–${naira(x.to)} at ${Math.round(x.rate * 100)}%: ${naira(x.tax)}`),
          `Tax about ${naira(t.annualTax)} a year, ${naira(t.monthlyTax)} a month (${t.effectiveRatePct}% of gross).`,
          `Take-home after tax and pension: about ${naira(annualGross - t.annualTax - t.pension)} a year, ${naira(Math.round((annualGross - t.annualTax - t.pension) / 12 * 100) / 100)} a month.`,
        ], annualGross, t.pension, t.rentRelief, t.chargeable, t.annualTax, t.monthlyTax, grossSaid.value, annualRent, annualGross - t.annualTax - t.pension, (annualGross - t.annualTax - t.pension) / 12, ...t.bands.flatMap((x) => [x.from, x.to, x.tax, x.to - x.from]));
        break;
      }
    }
  }

  const topics = [...new Set(intents.flatMap((i) => TOPICS[i]))];
  // Tax rules only when the question is about tax: "my rent is 600k a year, how should I split my
  // salary?" pulled the rent-relief tax entry (and its source) into a salary plan.
  const aboutTax = intents.includes("tax") || /\b(?:tax|paye|relief|deduct\w*)\b/i.test(message);
  b.brief.knowledge = retrieveKnowledge(message, { topics, now }).filter((k) => aboutTax || !k.entry.topics.includes("tax"));
  for (const k of b.brief.knowledge) b.fig(...(k.entry.figures ?? []));
  return b.brief;
}

export function briefIsEmpty(brief: PlanningBrief): boolean {
  return !brief.intents.length && !brief.knowledge.length;
}
