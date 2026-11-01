import {
  BUDGETABLE_CATEGORIES,
  isBudgetableCategory,
  categoryLabel,
} from "./categorise.js";
import type { BudgetSuggestion } from "./budgets.js";

import { SAFE_FIN_ACTIONS, type SafeFinAction } from "./actionSafety.js";
import { parseDebtsFromMessage } from "./intelligence/planner.js";

export type ActionKind = SafeFinAction;

/**
 * Something the customer can confirm.
 *
 * An action is identified by `id`, and only the server decides what it does (see actionExecutor.ts),
 * so a client cannot name a route. `endpoint`, `method` and `body` are kept for older app builds and
 * always point at the confirm endpoint for this id.
 */
export interface ProposedAction {
  /** Server-issued, unguessable. The only thing the confirm request needs. */
  id: string;
  kind: ActionKind;
  label: string;
  summary: string;
  /** True when the product's PIN gate must pass before this executes. */
  requiresPin: boolean;
  /** What the executor will act on. Never contains a credential. */
  payload: Record<string, unknown>;
  /** Legacy shape for older clients: always the confirm endpoint for `id`. */
  endpoint: string;
  method: "PUT" | "POST";
  body: Record<string, unknown>;
}

/** Every action kind this proposer may emit, so the two lists cannot drift apart. */
export const PROPOSABLE_ACTIONS: readonly SafeFinAction[] = SAFE_FIN_ACTIONS;

const MONEY_MOVING_INTENT =
  /\b(send|transfer|pay|top\s*up|topup|buy|purchase|recharge|withdraw|fund|deposit|move)\b/i;

export function looksLikeMoneyMovement(message: string): boolean {
  return MONEY_MOVING_INTENT.test(String(message ?? ""));
}

const AFFORDABILITY_INTENT =
  /\b(can|could|should)\s+i\b|\bdo\s+i\s+have\s+enough\b|\bis\s+it\s+(safe|wise|ok|okay|sensible)\b|\bcan\s+i\s+afford\b|\bafford\b/i;

/**
 * Planning, not buying: "I earn ₦180,000, how much should I save?" names an INCOME and asks for a
 * plan. Read as "can I afford ₦180,000?" it was answered with a balance shortfall (found in testing).
 */
const PLANNING_OR_INCOME =
  /\b(?:i|we)\s+(?:earn|make|get\s+paid|receive|take\s+home)\b|\b(?:my|monthly|net|take[\s-]*home)\s+(?:salary|income|pay)\b|\b(?:salary|income|earnings?)\s+(?:is|of)\b|\bhow\s+much\s+(?:should|must|can)\s+i\s+(?:save|spend|keep|budget|set\s+aside|put\s+aside)\b|\bwhat\s+(?:percent\w*|%)\b|\bpercent(?:age)?s?\b|\bmoney\s*manager\b|\b(?:split|divide|share)\s+(?:my\s+)?(?:salary|income|pay|money)\b/i;

export function isPlanningOrIncomeQuestion(message: string): boolean {
  return PLANNING_OR_INCOME.test(String(message ?? ""));
}

export function affordabilityAmountInQuestion(message: string): number | null {
  const text = String(message ?? "");
  const amount = parseAmount(text);
  if (amount === null || !AFFORDABILITY_INTENT.test(text) || looksLikeMoneyMovement(text)) return null;
  if (isPlanningOrIncomeQuestion(text)) return null;
  return amount;
}

export function spendAmountInQuestion(message: string): number | null {
  const text = String(message ?? "");
  const amount = parseAmount(text);
  if (amount === null) return null;
  if (isPlanningOrIncomeQuestion(text) && !looksLikeMoneyMovement(text)) return null;
  if (!AFFORDABILITY_INTENT.test(text) && !looksLikeMoneyMovement(text)) return null;
  return amount;
}

const AFFORDABILITY_EXPLANATION_FOLLOW_UP =
  /^\s*(?:why\b|what do you mean\b|explain\b|how did you (?:work|calculate|decide)\b)/i;

/**
 * Resolve only a direct explanation follow-up to the immediately preceding affordability turn.
 * The route rebuilds the assessment from fresh wallet data; it never reuses the old verdict.
 */
export function affordabilityAmountForTurn(
  message: string,
  history: ReadonlyArray<{ role: "user" | "assistant"; text: string }>,
): number | null {
  const direct = spendAmountInQuestion(message);
  if (direct !== null) return direct;
  if (!AFFORDABILITY_EXPLANATION_FOLLOW_UP.test(String(message ?? ""))) return null;
  if (history.at(-1)?.role !== "assistant") return null;
  const previousUser = history.at(-2);
  if (previousUser?.role !== "user") return null;
  return affordabilityAmountInQuestion(previousUser.text);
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

const ISO_DAY_BY_NAME: Readonly<Record<string, number>> = {
  monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7,
};

export interface ParsedCadence {
  frequency: "daily" | "weekly" | "monthly";
  executionDay: number | null;
  /** How the customer said it, echoed back in the confirmation so they recognise their own words. */
  phrase: string;
}

/**
 * Read a saving cadence out of "every week", "every Friday", "monthly", "each day".
 *
 * Returns null when none is stated, so Fin asks rather than guessing how often to take money.
 * A named weekday is checked before "week", because "every Friday" contains both.
 */
export function parseSavingCadence(text: string): ParsedCadence | null {
  const s = String(text ?? "").toLowerCase();

  for (const [name, iso] of Object.entries(ISO_DAY_BY_NAME)) {
    if (new RegExp(`\\b(?:every|each|on)\\s+${name}s?\\b`).test(s)) {
      return { frequency: "weekly", executionDay: iso, phrase: `every ${name}` };
    }
  }

  if (/\b(?:every|each)\s+day\b|\bdaily\b/.test(s)) {
    return { frequency: "daily", executionDay: null, phrase: "every day" };
  }
  if (/\b(?:every|each)\s+week\b|\bweekly\b|\ba\s+week\b|\bper\s+week\b/.test(s)) {
    // No day named: Monday, stated in the confirmation so the customer can see it.
    return { frequency: "weekly", executionDay: 1, phrase: "every week, on a Monday" };
  }

  const monthDay = /\b(?:on\s+the\s+)?(\d{1,2})(?:st|nd|rd|th)\s+of\s+(?:every|each)\s+month\b/.exec(s);
  if (monthDay) {
    const day = Number(monthDay[1]);
    if (day >= 1 && day <= 31) {
      return { frequency: "monthly", executionDay: day, phrase: `on the ${day}th of every month` };
    }
  }
  if (/\b(?:every|each)\s+month\b|\bmonthly\b|\ba\s+month\b|\bper\s+month\b/.test(s)) {
    return { frequency: "monthly", executionDay: 1, phrase: "every month, on the 1st" };
  }

  return null;
}

/** Intent to arrange automatic saving, as opposed to setting a savings target. */
const AUTO_SAVE_INTENT =
  /\b(save|saving|savings|vault|put\s+aside|set\s+aside|auto\s*-?\s*fund|autofund|automatic(?:ally)?)\b/i;

/**
 * The customer is explicitly asking to change their existing arrangement.
 * Only proposed when the words ask for an edit, since "save ₦5,000 every week" could also mean a new one.
 */
const CHANGE_INTENT =
  /\b(change|update|edit|adjust|increase|reduce|raise|lower|reset|modify|instead|make\s+(?:it|my|the)|move\s+it\s+to|switch\s+it\s+to)\b/i;


/**
 * A Vault name from the customer's own words, e.g. "save 5000 weekly for school fees" gives School fees.
 * With no stated purpose it is Savings. Reads one message; the proposer should call `vaultNameFor`.
 */
export function vaultNameFromMessage(text: string): string {
  const m = /\b(?:for|towards|toward|to\s+buy|for\s+my)\s+(?:my\s+|a\s+|an\s+|the\s+)?([a-z][a-z\s'-]{1,40})/i.exec(
    String(text ?? ""),
  );
  if (!m) return "Savings";
  const cleaned = m[1]!
    .replace(/\b(every|each|per)\s+(day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b.*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned || cleaned.length < 2) return "Savings";
  const name = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return name.length > 60 ? name.slice(0, 60) : name;
}

/**
 * The Vault name for this proposal, looking back through recent customer messages when the latest
 * one does not name a purpose, so a corrected amount keeps the name Fin already mentioned.
 * Bounded to a few messages, newest first. Falls back to Savings.
 */
export function vaultNameFor(input: {
  message: string;
  priorMessages?: readonly string[];
}): string {
  const fromCurrent = vaultNameFromMessage(input.message);
  if (fromCurrent !== "Savings") return fromCurrent;

  for (const earlier of (input.priorMessages ?? []).slice(-VAULT_NAME_LOOKBACK).reverse()) {
    const name = vaultNameFromMessage(earlier);
    if (name !== "Savings") return name;
  }

  return "Savings";
}

/** How many earlier customer messages may supply a Vault name. */
const VAULT_NAME_LOOKBACK = 6;

export interface EligibleVault {
  id: number;
  name: string;
  /** The live schedule on this vault, when there is one (an edit rather than a creation). */
  scheduleId?: number | null;
}

export interface ProposalInput {
  message: string;
  existingBudgetCategories?: readonly string[];
  suggestions?: readonly BudgetSuggestion[];
  hasStatedIncome?: boolean;
  now?: Date;
  /** Vaults that could take an Auto Fund. Omitted means the caller could not load them. */
  eligibleVaults?: readonly EligibleVault[];
  /** Goals the customer already has open, so the same goal is not proposed again. */
  existingGoals?: readonly {
    id: number;
    name: string;
    target: number;
    targetDate: string | null;
    vaultId: number | null;
  }[];
  /**
   * Earlier customer messages in this conversation, oldest first.
   * Used only to recover the Vault name; every other decision uses the current message.
   */
  priorMessages?: readonly string[];
  /** Names of bills already tracked in Money Manager, so the same bill is not offered twice. */
  existingBillNames?: readonly string[];
  /** Debts already recorded with Fin, so the same debt at the same balance is not offered again. */
  existingDebts?: readonly { name: string; balance: number }[];
  /** Mints the id for each action. Injected so tests can make ids deterministic. */
  makeId?: () => string;
}

export function proposeActions(input: ProposalInput): ProposedAction[] {
  const message = String(input.message ?? "");
  const now = input.now ?? new Date();
  const lower = message.toLowerCase();
  const out: ProposedAction[] = [];

  let seq = 0;
  const nextId = () => (input.makeId ? input.makeId() : `fa_local_${now.getTime()}_${seq++}`);

  /**
   * Assemble one action.
   * `endpoint` is written only here and is always the confirm route for this id, so a proposal
   * cannot name a money-moving endpoint.
   */
  const action = (a: {
    kind: ActionKind;
    label: string;
    summary: string;
    requiresPin: boolean;
    payload: Record<string, unknown>;
  }): ProposedAction => {
    const id = nextId();
    return {
      id,
      kind: a.kind,
      label: a.label,
      summary: a.summary,
      requiresPin: a.requiresPin,
      payload: a.payload,
      endpoint: `/api/fin/actions/${id}/confirm`,
      method: "POST",
      body: {},
    };
  };

  const amount = parseAmount(message);
  const months = parseMonths(message, now);
  const cadence = parseSavingCadence(message);

  /*
   * A stated cadence ("save ₦20,000 every week") means the amount is a contribution, not a target.
   * Fin offers no button for it: Auto Fund is only for locked vaults (`vaultAcceptsNewAutoFund`),
   * Fin opens only Flexible vaults, and the lock is the customer's choice on the create screen.
   * `fin/destinations.ts` links to that screen or the locked Vault they have.
   */

  // Skip a savings goal when a Vault is already offered: one request, one button.
  const alreadyOfferedAutoFund = out.some((a) => a.kind === "create_vault");

  // A stated cadence means the amount is a contribution, so do not offer a target Vault for it.
  const cadenceWasStated = cadence !== null;
  const wantsGoal = /\b(save|saving|save up|goal|target|put aside|set aside)\b/.test(lower);
  if (wantsGoal && amount !== null && !alreadyOfferedAutoFund && !cadenceWasStated) {
    const targetDate = months
      ? new Date(now.getTime() + months * 30.44 * 86_400_000).toISOString().slice(0, 10)
      : null;

    /*
     * Do not offer a goal the customer already has. With no cadence stated, nothing is offered
     * and Fin asks how often instead.
     */
    const alreadyRecorded = (input.existingGoals ?? []).some(
      (g) => Math.abs(g.target - amount) < 0.01 && (g.targetDate ?? null) === targetDate,
    );

    /*
     * A savings target is offered as a Vault carrying that target, so progress is real and visible.
     * An empty Vault moves nothing, so no cadence or PIN is needed. An existing matching goal is
     * attached via `linkGoalId`.
     */
    const goalNeedingAVault = (input.existingGoals ?? []).find(
      (g) => Math.abs(g.target - amount) < 0.01 && g.vaultId === null,
    );

    out.push(
      action({
        kind: "create_vault",
        label: "Open a Vault for this",
        summary:
          `Open a Vault called ${vaultNameFor(input)} with a ${money(amount)} target` +
          (months ? `, to reach by ${targetDate}` : "") +
          `. It starts empty and nothing is taken today — you add money when you are ready` +
          (goalNeedingAVault ? `, and the goal you already recorded will track against it` : "") +
          `.`,
        requiresPin: false,
        payload: {
          name: vaultNameFor(input),
          targetAmount: amount,
          // Attach the goal they already wrote down, so it starts tracking.
          ...(goalNeedingAVault ? { linkGoalId: goalNeedingAVault.id } : {}),
          /*
           * Create a goal alongside the Vault only when there is a deadline. Progress and the
           * "fully funded" alert read the linked Vault, so the date is all a goal adds.
           */
          ...(!alreadyRecorded && !goalNeedingAVault && months ? { goal: { targetDate } } : {}),
        },
      }),
    );
  }

  /*
   * Funding a goal that already exists. Offer a Vault at the goal's own target, linked to it.
   * No cadence or Auto Fund is invented, and an empty Vault needs no PIN. Deletion is never
   * offered unprompted; it is handled below.
   */
  const alreadyOfferingAVault = out.some((a) => a.kind === "create_vault");
  const mentionsGoals = /\b(goal|goals|target|targets)\b/i.test(lower);

  // Read removal intent first, so funding offers do not crowd out the delete buttons asked for.
  const wantsGoalRemoved =
    /\b(delete|remove|clear|cancel|get\s+rid\s+of|take\s+off|drop)\b/i.test(lower) &&
    /\b(goal|goals|target|targets)\b/i.test(lower);

  // A stated cadence asks for automatic saving, which the Flexible vaults offered here cannot take.
  if (
    !alreadyOfferingAVault &&
    !wantsGoalRemoved &&
    !cadenceWasStated &&
    (mentionsGoals || AUTO_SAVE_INTENT.test(lower))
  ) {
    const unlinked = (input.existingGoals ?? []).filter((g) => g.vaultId === null);
    // Largest first, at most two.
    const ordered = [...unlinked].sort((a, b) => b.target - a.target).slice(0, 2);

    for (const goal of ordered) {
      out.push(
        action({
          kind: "create_vault",
          label: `Open a Vault for ${money(goal.target)}`,
          summary:
            `Open a Vault called ${goal.name || "Savings"} with a ${money(goal.target)} target and ` +
            `link your existing goal to it, so progress starts being tracked. It starts empty, ` +
            `nothing is taken today, and you add money when you are ready.`,
          requiresPin: false,
          payload: {
            name: goal.name || "Savings",
            targetAmount: goal.target,
            linkGoalId: goal.id,
          },
        }),
      );
    }
  }

  /*
   * Removing a savings goal. One button per goal, never a bulk delete, so nothing is removed that
   * the customer did not see.
   */
  if (wantsGoalRemoved) {
    const candidates = (input.existingGoals ?? []).filter(
      (g) =>
        // Only a goal with no Vault behind it. Removing a linked goal would stop the progress figure
        // and "fully funded" alert on real savings.
        g.vaultId === null &&
        (amount === null || Math.abs(g.target - amount) < 0.01),
    );
    // Duplicates first: they are the ones a customer is most likely clearing.
    const ordered = [...candidates].sort((a, b) => {
      const dupA = candidates.filter((g) => Math.abs(g.target - a.target) < 0.01).length;
      const dupB = candidates.filter((g) => Math.abs(g.target - b.target) < 0.01).length;
      return dupB - dupA;
    });

    for (const goal of ordered.slice(0, 3)) {
      out.push(
        action({
          kind: "delete_goal",
          label: `Remove the ${money(goal.target)} goal`,
          summary:
            `Remove the savings goal of ${money(goal.target)}` +
            (goal.targetDate ? ` set for ${goal.targetDate}` : ` with no date set`) +
            `. Nothing else changes — no Vault is closed and no money moves.`,
          requiresPin: false,
          payload: { goalId: goal.id },
        }),
      );
    }
  }

  const wantsBudget = /\b(budget|limit|cap|spend no more|stick to)\b/.test(lower);
  if (wantsBudget) {
    const category = parseCategory(message);
    if (category && amount !== null && isBudgetableCategory(category)) {
      const existing = input.existingBudgetCategories ?? [];
      const isChange = existing.includes(category);
      out.push(
        action({
          kind: "create_budget",
          label: isChange ? "Update this budget" : "Set this budget",
          summary: `${isChange ? "Change" : "Set"} the ${categoryLabel(category)} budget to ` +
            `${money(amount)} a month.`,
          requiresPin: false,
          payload: { category, limit: amount },
        }),
      );
    } else if (!category && input.suggestions?.length) {
      for (const s of input.suggestions.slice(0, 3)) {
        out.push(
          action({
            kind: "create_budget",
            label: `Budget ${money(s.suggested)} for ${s.label}`,
            summary: `Set the ${s.label} budget to ${money(s.suggested)} a month. You have averaged ` +
              `${money(s.observedMonthlyAverage)} a month over the last ${s.monthsObserved} months.`,
            requiresPin: false,
            payload: { category: s.category, limit: s.suggested },
          }),
        );
      }
    }
  }

  const statesIncome = /\b(i earn|i make|my salary|my income|i am paid|i get paid)\b/.test(lower);
  if (statesIncome && amount !== null && !input.hasStatedIncome) {
    out.push(
      action({
        kind: "remember_income",
        label: "Remember this",
        summary: `Remember that your monthly income is ${money(amount)}, so plans and the health ` +
          `check use it instead of only what arrives in this wallet.`,
        requiresPin: false,
        payload: { value: amount },
      }),
    );
  }

  /*
   * "Remind me to pay my rent of ₦150k on the 25th every month."
   *
   * Tracking a bill writes a reminder and nothing else, so it needs no PIN. Paying it stays on the
   * bill and transfer screens, each with its own PIN check.
   */
  const bill = parseBillRequest(message, now);
  if (bill) {
    const known = (input.existingBillNames ?? []).some((n) => n.toLowerCase() === bill.name.toLowerCase());
    if (!known) {
      out.push(
        action({
          kind: "track_bill",
          label: "Track this bill",
          summary:
            `Track ${bill.name}, ${money(bill.amount)} ${bill.frequency}, next due ${bill.nextDueDate}. ` +
            `You get a reminder two days before. Nothing is paid automatically.`,
          requiresPin: false,
          payload: { ...bill },
        }),
      );
    }
  }

  /*
   * "I owe Carbon ₦150,000 at 5% a month and Fairmoney ₦80,000."
   *
   * Offered as one button for all the debts in the message, so the payoff plan Fin just worked out
   * can be kept and reused next time. It writes a planning record the customer reported; nothing is
   * paid and nothing is checked with the lender, and the summary says so.
   */
  const debtsInMessage = DEBT_STATEMENT.test(lower)
    ? parseDebtsFromMessage(message).filter((d) => Number(d.balance) >= 1000).slice(0, 5)
    : [];
  const newDebts = debtsInMessage.filter(
    (d) =>
      !(input.existingDebts ?? []).some(
        (e) => e.name.toLowerCase() === String(d.name).toLowerCase() && Math.abs(e.balance - Number(d.balance)) < 0.01,
      ),
  );
  if (newDebts.length) {
    const described = newDebts.map((d) => `${d.name} ${money(Number(d.balance))}`).join(", ");
    out.push(
      action({
        kind: "record_debt",
        label: newDebts.length === 1 ? "Remember this debt" : "Remember these debts",
        summary:
          `Keep a note of ${described} so your payoff plan can use ${newDebts.length === 1 ? "it" : "them"} next time. ` +
          `This is your own record: nothing is paid and the lender is not contacted.`,
        requiresPin: false,
        payload: {
          debts: newDebts.map((d) => ({
            name: d.name,
            balance: Number(d.balance),
            monthlyRatePct: Number(d.monthlyRatePct ?? 0),
            minimumPayment: Number(d.minimumPayment ?? 0),
          })),
        },
      }),
    );
  }

  return out.slice(0, 3);
}

/** The customer is describing money they owe, not asking about a loan in general. */
const DEBT_STATEMENT =
  /\b(i owe|i dey owe|i borrowed|i took (?:a )?loan|my loans?|my debts?|owing|i have (?:a )?(?:loan|debt)s?|loan app)\b/i;

const KNOWN_BILLS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/\brent\b/i, "Rent", "rent"],
  [/\bschool\s*fees?\b/i, "School fees", "school"],
  [/\bdstv\b/i, "DStv", "cable"],
  [/\bgotv\b/i, "GOtv", "cable"],
  [/\bstartimes\b/i, "StarTimes", "cable"],
  [/\b(electricity|nepa|light\s+bill|prepaid\s+meter)\b/i, "Electricity", "electricity"],
  [/\b(internet|wifi|wi-fi|broadband)\b/i, "Internet", "data"],
  [/\binsurance\b/i, "Insurance", "insurance"],
  [/\bloan\b/i, "Loan repayment", "loan"],
  [/\b(ajo|esusu|contribution|dues)\b/i, "Contribution", "transfers"],
];

const BILL_INTENT = /\b(remind\s+me|track|bill|due|pay\s+(?:my|the|for)|i\s+pay)\b/i;

export interface ParsedBill {
  name: string;
  category: string;
  amount: number;
  frequency: "monthly" | "quarterly" | "yearly";
  nextDueDate: string;
}

/**
 * Read a recurring bill out of a message: what it is, how much, how often and on which day.
 * All four must be stated; nothing is guessed. Returns null otherwise.
 */
export function parseBillRequest(text: string, now: Date = new Date()): ParsedBill | null {
  const s = String(text ?? "");
  if (!BILL_INTENT.test(s)) return null;

  const frequency = /\b(quarterly|every\s+(?:3|three)\s+months)\b/i.test(s)
    ? "quarterly"
    : /\b(yearly|annually|every\s+year|a\s+year|per\s+year)\b/i.test(s)
      ? "yearly"
      : /\b(monthly|every\s+month|each\s+month|a\s+month|per\s+month)\b/i.test(s)
        ? "monthly"
        : null;
  if (!frequency) return null;

  const dayMatch = /\b(?:on\s+(?:the\s+)?)?(\d{1,2})(?:st|nd|rd|th)\b/i.exec(s) ?? /\bon\s+the\s+(\d{1,2})\b/i.exec(s);
  const endOfMonth = /\bend\s+of\s+(?:the|every|each)\s+month\b/i.test(s);
  const day = endOfMonth ? 31 : dayMatch ? Number(dayMatch[1]) : null;
  if (!day || day < 1 || day > 31) return null;

  // Remove the day so "25th" is never read as the amount.
  const amount = parseAmount(s.replace(/\b\d{1,2}(?:st|nd|rd|th)\b/gi, " "));
  if (amount === null) return null;

  let name: string | null = null;
  let category = "other";
  for (const [pattern, label, key] of KNOWN_BILLS) {
    if (pattern.test(s)) {
      name = label;
      category = key;
      break;
    }
  }
  if (!name) {
    const m = /\bpay\s+(?:my\s+|the\s+|for\s+)?([a-z][a-z' ]{2,30}?)\s+(?:of|for|bill|fee|fees|on|every|monthly|₦|ngn|\d)/i.exec(s);
    if (!m) return null;
    const words = m[1]!.trim();
    name = words.charAt(0).toUpperCase() + words.slice(1);
  }

  return { name, category, amount, frequency, nextDueDate: nextDueOnDay(day, now) };
}

/** The next date falling on `day` of the month, today included, in Lagos time. */
export function nextDueOnDay(day: number, now: Date): string {
  const lagos = new Date(now.getTime() + 60 * 60_000);
  let y = lagos.getUTCFullYear();
  let m = lagos.getUTCMonth();
  const clamp = (yy: number, mm: number) => Math.min(day, new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate());
  if (clamp(y, m) < lagos.getUTCDate()) {
    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
  }
  return new Date(Date.UTC(y, m, clamp(y, m))).toISOString().slice(0, 10);
}

export function buildActionInstruction(actions: readonly ProposedAction[]): string {
  if (!actions.length) return "";
  const list = actions.map((a) => `- ${a.label}: ${a.summary}`).join("\n");
  const anyPin = actions.some((a) => a.requiresPin);

  return `## SOMETHING THE CUSTOMER CAN CONFIRM
Alongside your reply, the app is showing the customer a button for each of these:
${list}

Mention in one short sentence that they can confirm it, and say what it would do in their own terms.

DO NOT DESCRIBE THE BUTTON. This happened, and it reads badly: "A button is showing alongside this reply — tapping it would save a ₦500,000.00 goal to your account if you haven't already recorded one." Three things wrong with it. The customer can see the button, so narrating its existence wastes the one sentence you had. "Tapping it would…" explains the mechanics of an interface rather than telling them anything about their money. And "if you haven't already recorded one" is a hedge — you are not offered a button for something that already exists, so that doubt is yours and not theirs, and voicing it makes the whole offer sound uncertain.

Say what it would do, in terms of their money, and stop. Never write "a button is showing", "tapping it will", "the button below", or any variant.

NEVER say you have done it. At the moment you are writing, nothing has been created, changed or saved — it happens only when the customer taps the button, and you will be told separately once it has. Do not write "I have set your budget", "your goal is created", "noted" or anything else implying the record now exists.

That cuts both ways. When something HAS been confirmed, it appears earlier in this conversation as a plain statement of what was done, written after the system actually did it. Those statements are true. Do not contradict one, do not repeat it back as though it were still pending, and if the customer asks whether it went through, read the answer from there rather than saying you cannot tell.${
    anyPin
      ? `\n\nOne of these needs their transaction PIN, which the app will ask for on its own screen. Never ask for the PIN yourself and never accept one typed into this conversation.`
      : ""
  }

Do not repeat the figures more than once, and do not list the buttons — the customer can see them.

WHERE TWO BUTTONS ARE SHOWN, THEY ARE THE CHOICE. Two options mean the request was genuinely ambiguous, and the customer decides, not you. Name the difference in one short sentence and stop. Do not recommend one.

NEVER SEND THEM TO ANOTHER SCREEN FOR SOMETHING A BUTTON ABOVE DOES. A Vault with its target, a budget and a goal are all set up from here once they confirm. Telling a customer to go and find the Vaults section, when the button to do it is next to your reply, is the failure this was built to remove.

THE ONE THING A VAULT BUTTON DOES NOT DO is set up money going in automatically. That needs their transaction PIN, so it happens on the Vault screen — and when it is relevant the app shows them a separate link that opens it, described further down if so. So never promise that confirming this button will start automatic saving, and never ask them how often or on which day: those answers are collected by that screen, not by you.`;
}

export const MONEY_MOVEMENT_REFUSAL = `## THIS MESSAGE LOOKS LIKE AN INSTRUCTION TO MOVE MONEY
You cannot move money, and you must not imply that you have or that you will.

Say so in one clause and name where to do it: transfers and adding money are on the Home screen, airtime and data and bills are under Services, and cards are in the Cards tab. Then, if there is something useful you can say about the amount they mentioned — whether it fits their balance, what it would leave them with — say that.

Never ask for a PIN, an account number, a card number or any credential. PulsePay never asks for those in a conversation, and a customer who is asked here has been taught that it is normal.`;
