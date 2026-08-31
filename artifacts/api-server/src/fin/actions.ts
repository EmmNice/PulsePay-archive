/**
 * Fin proposes; the customer confirms; PulsePay executes.
 *
 * ## The decision that makes this safe
 *
 * A proposal's numbers come from the CUSTOMER'S OWN MESSAGE or from measured data. Never
 * from the model.
 *
 * The obvious implementation is to have the model emit a JSON block — "create a goal of
 * ₦500,000 over 6 months" — and act on it. That puts a language model in the position of
 * originating the figures in a stored financial record. It will usually be right. When it is
 * wrong it will be confidently wrong, the customer will see a plausible number in a
 * confirmation dialog, and the mistake will be indistinguishable from a correct one.
 *
 * So the parsing happens here, deterministically, over the text the customer typed. If they
 * wrote "help me save 500k in 6 months", the proposal carries ₦500,000.00 and 6 months
 * because those characters are in their message. If nothing parses, there is no proposal and
 * Fin simply answers in prose.
 *
 * ## Nothing here moves money
 *
 * Budgets, goals and remembered details are STATE. Getting one wrong costs an edit.
 *
 * Transfers, airtime, bill payments and card operations move money, and are deliberately
 * absent — not because a confirmation step could not be built, but because conversational
 * intent is the wrong input for an irreversible debit. "Send 5,000 to my brother" is
 * ambiguous about which brother, which account, and whether it was a question. PulsePay
 * already has screens for these, with PIN entry, fraud controls, idempotency keys and KYC
 * limits attached; a chat confirmation would either bypass those or duplicate them badly.
 * `MONEY_MOVING_INTENT` detects the request so Fin can point at the right screen instead.
 *
 * ## A proposal is a pre-filled form, not a new execution path
 *
 * Each one names an existing endpoint from PR A and the exact body to send. Confirming is
 * the ordinary authenticated request the settings screen would make, so it inherits the same
 * validation, the same ownership predicates and the same error handling. There is no second
 * way to write a budget.
 */

import {
  BUDGETABLE_CATEGORIES,
  isBudgetableCategory,
  categoryLabel,
} from "./categorise.js";
import type { BudgetSuggestion } from "./budgets.js";

export type ActionKind = "create_budget" | "create_goal" | "remember_income";

export interface ProposedAction {
  kind: ActionKind;
  /** What the button says. Short, and phrased as the thing it will do. */
  label: string;
  /** One line describing the outcome in full, for the confirmation surface. */
  summary: string;
  /** The existing endpoint that performs it. */
  endpoint: string;
  method: "PUT" | "POST";
  body: Record<string, unknown>;
}

/**
 * Requests that move money. Detected in order to REFUSE, never to act.
 *
 * Deliberately broad. A false positive means Fin declines something and points at the right
 * screen, which is a small annoyance. A false negative means a debit originating from a
 * chat message.
 */
const MONEY_MOVING_INTENT =
  /\b(send|transfer|pay|top\s*up|topup|buy|purchase|recharge|withdraw|fund|deposit|move)\b/i;

/** Whether the message is asking for money to be moved. */
export function looksLikeMoneyMovement(message: string): boolean {
  return MONEY_MOVING_INTENT.test(String(message ?? ""));
}

/**
 * Asking whether an amount is a sensible thing to part with.
 *
 * Narrower than the money-movement pattern on purpose. That one is broad because its cost of
 * being wrong is a declined request; this one decides whether a whole block of computed
 * arithmetic enters the prompt, and a false positive there puts an affordability verdict in
 * front of somebody who asked how much they spent on food.
 *
 * So it requires an explicit deliberation phrasing — "can I", "should I", "is it wise",
 * "do I have enough" — rather than the mere presence of a verb.
 */
const AFFORDABILITY_INTENT =
  /\b(can|could|should)\s+i\b|\bdo\s+i\s+have\s+enough\b|\bis\s+it\s+(safe|wise|ok|okay|sensible)\b|\bcan\s+i\s+afford\b|\bafford\b/i;

/**
 * The amount the customer is weighing up, if they are weighing one up.
 *
 * ## Why this exists
 *
 * `assessAffordability` in cashflow.ts has been complete, tested and **never called** — so
 * "Can I afford ₦100,000 right now?", which is one of the suggested prompts on both the web
 * and mobile Fin screens, was answered by the model doing the arithmetic itself from a
 * balance and a run rate. That is precisely what this codebase forbids everywhere else: see
 * finContext.ts on why period totals are computed here rather than by the model, and
 * actions.ts above on why a model never originates a financial figure.
 *
 * This is the missing half — the bit that decides there is an amount worth assessing and
 * what it is. The assessment itself was already written.
 *
 * ## Why money-movement messages count too
 *
 * `MONEY_MOVEMENT_REFUSAL` already instructs Fin, after declining, to say "if there is
 * something useful you can say about the amount they mentioned — whether it fits their
 * balance, what it would leave them with". Until now Fin had to work that out unaided. So
 * "send ₦50,000 to John" gets the assessment as well: the refusal is unchanged and the
 * follow-through it asks for becomes a computed figure instead of a guess.
 *
 * @returns the amount in naira, or null when the customer is not weighing up a purchase or
 *          did not name a figure. Null is the common case and costs nothing — the prompt
 *          simply carries no affordability block, and Fin asks for the amount if it needs one.
 */
export function spendAmountInQuestion(message: string): number | null {
  const text = String(message ?? "");
  const amount = parseAmount(text);
  if (amount === null) return null;
  if (!AFFORDABILITY_INTENT.test(text) && !looksLikeMoneyMovement(text)) return null;
  return amount;
}

/* -------------------------------------------------------------------------- */
/* Parsing                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * An amount written the way Nigerians write amounts.
 *
 * `500k`, `2m`, `₦500,000`, `500000`, `1.5m` all appear in real messages. Parsed here so the
 * proposal carries an exact figure, and Fin is separately required by the voice standard to
 * echo it back in full — the customer should see ₦500,000.00 in the confirmation, never
 * "500k", because the point of the confirmation is to check the number.
 */
export function parseAmount(text: string): number | null {
  const cleaned = String(text ?? "").replace(/,/g, "");
  const match = /(?:₦|ngn\s*)?(\d+(?:\.\d+)?)\s*(k|m)?\b/i.exec(cleaned);
  if (!match) return null;

  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return null;

  const suffix = (match[2] ?? "").toLowerCase();
  const amount = suffix === "k" ? base * 1_000 : suffix === "m" ? base * 1_000_000 : base;

  /*
   * A bare number under 100 with no suffix is not an amount.
   *
   * "save 6 months of rent" and "cut my data by 20" both contain a number and neither is a
   * naira figure. Refusing is right: a proposal for ₦6.00 is noise, and the customer can
   * always state the amount properly.
   */
  if (!suffix && amount < 100) return null;
  if (amount > 1_000_000_000) return null;
  return amount;
}

/** A horizon in whole months, from the phrasings customers actually use. */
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

  // "by December", "by December 2027" — resolved to the end of that month.
  const MONTHS = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const named = new RegExp(`\\bby\\s+(${MONTHS.join("|")})(?:\\s+(\\d{4}))?\\b`).exec(s);
  if (named) {
    const monthIndex = MONTHS.indexOf(named[1]!);
    const year = named[2]
      ? Number(named[2])
      : // No year given: the next occurrence of that month, which is what "by December" means
        // in November and what "by March" means in December.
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

/** A budgetable category named in the message, matched on its own label and key. */
export function parseCategory(text: string): string | null {
  const s = String(text ?? "").toLowerCase();
  /*
   * Longest label first, so "cable tv" is not matched as "cable" against a different
   * category, and so a two-word label wins over a one-word substring of it.
   */
  const ordered = [...BUDGETABLE_CATEGORIES].sort((a, b) => b.label.length - a.label.length);
  for (const c of ordered) {
    if (s.includes(c.label.toLowerCase()) || new RegExp(`\\b${c.key}\\b`).test(s)) return c.key;
  }
  // Words customers use that are not the label.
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

/* -------------------------------------------------------------------------- */
/* Proposals                                                                  */
/* -------------------------------------------------------------------------- */

export interface ProposalInput {
  /** What the customer typed, verbatim. */
  message: string;
  /** Categories they already budget, so an existing one is proposed as a change, not a new one. */
  existingBudgetCategories?: readonly string[];
  /** Measured suggestions, used when the customer asks for a budget without naming figures. */
  suggestions?: readonly BudgetSuggestion[];
  /** Whether an income figure is already remembered, so it is not proposed again. */
  hasStatedIncome?: boolean;
  now?: Date;
}

/**
 * The actions worth offering for this message.
 *
 * Returns an empty array far more often than not, and that is the intended behaviour: a
 * proposal appears when the customer has clearly described a thing to set up, and questions
 * about their spending get an answer rather than a button.
 */
export function proposeActions(input: ProposalInput): ProposedAction[] {
  const message = String(input.message ?? "");
  const now = input.now ?? new Date();
  const lower = message.toLowerCase();
  const out: ProposedAction[] = [];

  const amount = parseAmount(message);
  const months = parseMonths(message, now);

  /* ── A savings goal ─────────────────────────────────────────────────────── */
  const wantsGoal = /\b(save|saving|save up|goal|target|put aside|set aside)\b/.test(lower);
  if (wantsGoal && amount !== null) {
    /*
     * A name is not parsed out of the message. "Help me save 500k for my sister's wedding"
     * could name the goal, but extracting a name from free text produces things like "for my"
     * often enough to matter, and a goal called "for my" is worse than one called what the
     * customer typed into a field. The name is pre-filled with something plain and editable.
     */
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

  /* ── A budget ───────────────────────────────────────────────────────────── */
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
      /*
       * "Make me a budget" with no figures. The suggestions are MEASURED from the customer's
       * own past months, which is why they can be offered at all — a suggestion invented from
       * a rule of thumb would be a guess wearing a confirmation button.
       *
       * Three at most. A confirmation surface with seven buttons is not a decision, it is a
       * form, and the customer should meet those on the budgets screen instead.
       */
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

  /* ── Remembering an income figure ───────────────────────────────────────── */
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

  /*
   * At most two. Beyond that the reply becomes a menu, and the customer stops reading the
   * answer — which is the thing they actually asked for.
   */
  return out.slice(0, 3);
}

/**
 * The instruction block telling Fin how to talk about a proposal.
 *
 * Appended to the prompt only when there IS one, so Fin is never told about a button the
 * customer cannot see. The wording matters in one specific way: Fin must not claim the thing
 * has been done. A model that says "I've set your budget" when a confirmation is still
 * pending has lied about the customer's records.
 */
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

/**
 * What Fin says when asked to move money.
 *
 * Appended only for a message that looks like a payment instruction. It is a separate block
 * from the general "you cannot act" rule in the voice standard because that rule is about
 * capability, and this is about a specific request that has just been made — a customer who
 * has typed an instruction needs to be told where to go, not what Fin is.
 */
export const MONEY_MOVEMENT_REFUSAL = `## THIS MESSAGE LOOKS LIKE AN INSTRUCTION TO MOVE MONEY
You cannot move money, and you must not imply that you have or that you will.

Say so in one clause and name where to do it: transfers and adding money are on the Home screen, airtime and data and bills are under Services, and cards are in the Cards tab. Then, if there is something useful you can say about the amount they mentioned — whether it fits their balance, what it would leave them with — say that.

Never ask for a PIN, an account number, a card number or any credential. PulsePay never asks for those in a conversation, and a customer who is asked here has been taught that it is normal.`;
