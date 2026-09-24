import {
  BUDGETABLE_CATEGORIES,
  isBudgetableCategory,
  categoryLabel,
} from "./categorise.js";
import type { BudgetSuggestion } from "./budgets.js";

export type ActionKind = "create_budget" | "create_goal" | "remember_income";

export interface ProposedAction {
  kind: ActionKind;
  label: string;
  summary: string;
  endpoint: string;
  method: "PUT" | "POST";
  body: Record<string, unknown>;
}

const MONEY_MOVING_INTENT =
  /\b(send|transfer|pay|top\s*up|topup|buy|purchase|recharge|withdraw|fund|deposit|move)\b/i;

export function looksLikeMoneyMovement(message: string): boolean {
  return MONEY_MOVING_INTENT.test(String(message ?? ""));
}

const AFFORDABILITY_INTENT =
  /\b(can|could|should)\s+i\b|\bdo\s+i\s+have\s+enough\b|\bis\s+it\s+(safe|wise|ok|okay|sensible)\b|\bcan\s+i\s+afford\b|\bafford\b/i;

export function spendAmountInQuestion(message: string): number | null {
  const text = String(message ?? "");
  const amount = parseAmount(text);
  if (amount === null) return null;
  if (!AFFORDABILITY_INTENT.test(text) && !looksLikeMoneyMovement(text)) return null;
  return amount;
}

export function parseAmount(text: string): number | null {
  const cleaned = String(text ?? "").replace(/,/g, "");
  const match = /(?:₦|ngn\s*)?(\d+(?:\.\d+)?)\s*(k|m)?\b/i.exec(cleaned);
  if (!match) return null;

  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return null;

  const suffix = (match[2] ?? "").toLowerCase();
  const amount = suffix === "k" ? base * 1_000 : suffix === "m" ? base * 1_000_000 : base;

  if (!suffix && amount < 100) return null;
  if (amount > 1_000_000_000) return null;
  return amount;
}

export function parseMonths(text: string, now: Date = new Date()): number | null {
  const s = String(text ?? "").toLowerCase();

  const explicit = /\b(?:in|over|within|for)\s+(\d{1,2})\s*(month|months|mo)\b/.exec(s);
  if (explicit) {
    const n = Number(explicit[1]);
    return n >= 1 && n <= 120 ? n : null;
  }

  const years = /\b(?:in|over|within|for)\s+(\d{1,2})\s*(year|years|yr|yrs)\b/.exec(s);
  if (years) {
    const n = Number(years[1]) * 12;
    return n >= 1 && n <= 120 ? n : null;
  }

  const MONTHS = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const named = new RegExp(`\\bby\\s+(${MONTHS.join("|")})(?:\\s+(\\d{4}))?\\b`).exec(s);
  if (named) {
    const monthIndex = MONTHS.indexOf(named[1]!);
    const year = named[2]
      ? Number(named[2])
      :
        monthIndex > now.getUTCMonth()
        ? now.getUTCFullYear()
        : now.getUTCFullYear() + 1;
    const target = new Date(Date.UTC(year, monthIndex + 1, 0));
    const months = Math.round((target.getTime() - now.getTime()) / (30.44 * 86_400_000));
    return months >= 1 && months <= 120 ? months : null;
  }

  if (/\bthis year\b/.test(s)) {
    const endOfYear = new Date(Date.UTC(now.getUTCFullYear(), 11, 31));
    const months = Math.max(1, Math.round((endOfYear.getTime() - now.getTime()) / (30.44 * 86_400_000)));
    return months;
  }
  if (/\bnext year\b/.test(s)) return 12;

  return null;
}

export function parseCategory(text: string): string | null {
  const s = String(text ?? "").toLowerCase();
  const ordered = [...BUDGETABLE_CATEGORIES].sort((a, b) => b.label.length - a.label.length);
  for (const c of ordered) {
    if (s.includes(c.label.toLowerCase()) || new RegExp(`\\b${c.key}\\b`).test(s)) return c.key;
  }
  const synonyms: Record<string, string> = {
    airtime: "airtime",
    recharge: "airtime",
    "phone credit": "airtime",
    internet: "data",
    mb: "data",
    gb: "data",
    nepa: "electricity",
    light: "electricity",
    power: "electricity",
    dstv: "cable",
    gotv: "cable",
    "cable tv": "cable",
    netflix: "subscriptions",
    subscription: "subscriptions",
    transfer: "transfers",
    transfers: "transfers",
    sending: "transfers",
    fees: "fees",
    charges: "fees",
  };
  for (const [word, key] of Object.entries(synonyms)) {
    if (new RegExp(`\\b${word}\\b`).test(s)) return key;
  }
  return null;
}

function money(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface ProposalInput {
  message: string;
  existingBudgetCategories?: readonly string[];
  suggestions?: readonly BudgetSuggestion[];
  hasStatedIncome?: boolean;
  now?: Date;
}

export function proposeActions(input: ProposalInput): ProposedAction[] {
  const message = String(input.message ?? "");
  const now = input.now ?? new Date();
  const lower = message.toLowerCase();
  const out: ProposedAction[] = [];

  const amount = parseAmount(message);
  const months = parseMonths(message, now);

  const wantsGoal = /\b(save|saving|save up|goal|target|put aside|set aside)\b/.test(lower);
  if (wantsGoal && amount !== null) {
    const targetDate = months
      ? new Date(now.getTime() + months * 30.44 * 86_400_000).toISOString().slice(0, 10)
      : null;
    out.push({
      kind: "create_goal",
      label: "Set up this goal",
      summary: months
        ? `A savings goal of ${money(amount)} over ${months} month${months === 1 ? "" : "s"}, ` +
          `which works out at ${money(amount / months)} a month.`
        : `A savings goal of ${money(amount)}, with no date set.`,
      endpoint: "/api/fin/goals",
      method: "POST",
      body: { name: "Savings goal", target: amount, targetDate },
    });
  }

  const wantsBudget = /\b(budget|limit|cap|spend no more|stick to)\b/.test(lower);
  if (wantsBudget) {
    const category = parseCategory(message);
    if (category && amount !== null && isBudgetableCategory(category)) {
      const existing = input.existingBudgetCategories ?? [];
      const isChange = existing.includes(category);
      out.push({
        kind: "create_budget",
        label: isChange ? "Update this budget" : "Set this budget",
        summary: `${isChange ? "Change" : "Set"} the ${categoryLabel(category)} budget to ` +
          `${money(amount)} a month.`,
        endpoint: `/api/fin/budgets/${category}`,
        method: "PUT",
        body: { limit: amount },
      });
    } else if (!category && input.suggestions?.length) {
      for (const s of input.suggestions.slice(0, 3)) {
        out.push({
          kind: "create_budget",
          label: `Budget ${money(s.suggested)} for ${s.label}`,
          summary: `Set the ${s.label} budget to ${money(s.suggested)} a month. You have averaged ` +
            `${money(s.observedMonthlyAverage)} a month over the last ${s.monthsObserved} months.`,
          endpoint: `/api/fin/budgets/${s.category}`,
          method: "PUT",
          body: { limit: s.suggested },
        });
      }
    }
  }

  const statesIncome = /\b(i earn|i make|my salary|my income|i am paid|i get paid)\b/.test(lower);
  if (statesIncome && amount !== null && !input.hasStatedIncome) {
    out.push({
      kind: "remember_income",
      label: "Remember this",
      summary: `Remember that your monthly income is ${money(amount)}, so plans and the health ` +
        `check use it instead of only what arrives in this wallet.`,
      endpoint: "/api/fin/memory/monthly_income",
      method: "PUT",
      body: { value: amount },
    });
  }

  return out.slice(0, 3);
}

export function buildActionInstruction(actions: readonly ProposedAction[]): string {
  if (!actions.length) return "";
  const list = actions.map((a) => `- ${a.label}: ${a.summary}`).join("\n");
  return `## SOMETHING THE CUSTOMER CAN CONFIRM
Alongside your reply, the app is showing the customer a button for each of these:
${list}

Mention in one short sentence that they can confirm it, and say what it would do in their own terms.

NEVER say you have done it. Nothing has been created, changed or saved. It happens only when the customer taps the button. Do not write "I have set your budget", "your goal is created", "noted" or anything else implying the record now exists.

Do not repeat the figures more than once, and do not list the buttons — the customer can see them.`;
}

export const MONEY_MOVEMENT_REFUSAL = `## THIS MESSAGE LOOKS LIKE AN INSTRUCTION TO MOVE MONEY
You cannot move money, and you must not imply that you have or that you will.

Say so in one clause and name where to do it: transfers and adding money are on the Home screen, airtime and data and bills are under Services, and cards are in the Cards tab. Then, if there is something useful you can say about the amount they mentioned — whether it fits their balance, what it would leave them with — say that.

Never ask for a PIN, an account number, a card number or any credential. PulsePay never asks for those in a conversation, and a customer who is asked here has been taught that it is normal.`;
