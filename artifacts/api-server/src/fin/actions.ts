import {
  BUDGETABLE_CATEGORIES,
  isBudgetableCategory,
  categoryLabel,
} from "./categorise.js";
import type { BudgetSuggestion } from "./budgets.js";

import { SAFE_FIN_ACTIONS, type SafeFinAction } from "./actionSafety.js";

export type ActionKind = SafeFinAction;

/**
 * Something the customer can confirm.
 *
 * ## Why `payload` replaced a client-chosen endpoint
 *
 * This used to carry `endpoint`, `method` and `body`, and the client called whatever it was given.
 * It was safe only because this function happened to emit three fixed paths — a property of one
 * function, not of the design. An action is now identified by `id`, and the server alone decides
 * what that id means (see actionExecutor.ts). The client cannot name a route, least of all one that
 * moves money.
 *
 * `endpoint`, `method` and `body` are still populated, but they now ALWAYS point at the confirm
 * endpoint for this action's id. That is deliberate backwards compatibility: an app build already in
 * customers' hands calls `endpoint` blindly, and pointing it at the confirm route means those builds
 * start executing through the audited, idempotent path without needing to update. They cannot be
 * pointed anywhere else, because this is the only value this function ever writes.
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
  /** Legacy shape for older clients — always the confirm endpoint for `id`. */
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

/* ── Saving cadence ─────────────────────────────────────────────────────────────────────────── */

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
 * Returns null rather than a default when nothing is stated. A default here would be a guess about
 * how often to take somebody's money, and the confirmation would then show a schedule they never
 * asked for — which they might well approve without noticing. If the cadence is absent, Fin asks.
 *
 * A named weekday is checked before the bare "week", because "every Friday" contains both and the
 * day is the more specific fact.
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
    // No day named: Monday, stated plainly in the confirmation so it is the customer's choice to
    // accept rather than an assumption buried in a payload.
    return { frequency: "weekly", executionDay: 1, phrase: "every week, on a Monday" };
  }

  const monthDay = /\b(?:on\s+the\s+)?(\d{1,2})(?:st|nd|rd|th)\s+of\s+(?:every|each)\s+month\b/.exec(s);
  if (monthDay) {
    const day = Number(monthDay[1]);
    if (day >= 1 && day <= 28) {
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
 * The customer is asking to ALTER the arrangement they already have.
 *
 * This has to be stated, not inferred. "Save ₦5,000 every week" against an account that already has
 * a schedule is ambiguous between changing that one and starting another, and a customer who meant
 * the second and was offered the first is one tap away from having their existing arrangement
 * rewritten. So an edit is proposed only when the words ask for one.
 */
const CHANGE_INTENT =
  /\b(change|update|edit|adjust|increase|reduce|raise|lower|reset|modify|instead|make\s+(?:it|my|the)|move\s+it\s+to|switch\s+it\s+to)\b/i;

/** The customer is asking for a separate arrangement, not an edit to an existing one. */
const NEW_INTENT =
  /\b(new|another|separate|different|additional|extra|second|start\s+a|open\s+a|create\s+a|set\s+up\s+a)\b/i;

/** Occurrences in a year, for describing what a cadence adds up to. */
const PER_YEAR: Readonly<Record<string, number>> = { daily: 365, weekly: 52, monthly: 12 };

/**
 * A name for a Vault, taken from the customer's own words where they gave one.
 *
 * "save 5000 weekly for school fees" becomes School fees. Nothing is invented from an amount or a
 * date — with no stated purpose the vault is simply called Savings, which is honest and editable.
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

export interface EligibleVault {
  id: number;
  name: string;
  /** The live schedule on this vault, when there is one — an edit rather than a creation. */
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
  /**
   * Goals the customer already has open.
   *
   * Without this, "help me save ₦500,000" proposed a new goal every time it was asked — and a
   * customer who asked four times finished with four identical goals. A proposal has to know what
   * already exists before offering to create it.
   */
  existingGoals?: readonly {
    id: number;
    name: string;
    target: number;
    targetDate: string | null;
    vaultId: number | null;
  }[];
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
   *
   * `endpoint` is written here and only here, and it is always the confirm route for this id. That
   * is what makes it impossible for a proposal to name a money-moving endpoint: there is no
   * parameter through which a different path could be supplied.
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
   * Automatic saving, checked before the savings-goal branch below.
   *
   * "I want to save ₦20,000 every week" is a request to arrange a recurring contribution, not to
   * record a target — and it used to fall through to `create_goal`, which set a target and arranged
   * nothing. A stated cadence is what separates the two, so it is what this branch requires.
   *
   * Creating the schedule moves no money: it writes a mandate the existing worker collects later.
   * It is PIN-gated all the same, because that is what the Vault screen already requires for the
   * same record and Fin gets no relaxation.
   */
  if (AUTO_SAVE_INTENT.test(lower) && amount !== null && cadence !== null) {
    const vaults = input.eligibleVaults ?? [];
    const withSchedule = vaults.filter((v) => v.scheduleId);
    const wantsChange = CHANGE_INTENT.test(lower);
    const wantsNew = NEW_INTENT.test(lower);

    /** A new Vault, funded automatically. The target is disclosed, never hidden in a payload. */
    const proposeNewVault = () => {
      const perYear = PER_YEAR[cadence.frequency] ?? 12;
      const target = amount * perYear;
      const name = vaultNameFromMessage(message);
      out.push(
        action({
          kind: "create_vault",
          label: "Create this Vault",
          summary:
            `Open a new Vault called ${name}, saving ${money(amount)} ${cadence.phrase} ` +
            `automatically, with a ${money(target)} target — that is a year at this rate. ` +
            `It starts empty and nothing is taken today.`,
          requiresPin: true,
          payload: {
            name,
            targetAmount: target,
            autoFund: {
              amount,
              frequency: cadence.frequency,
              executionDay: cadence.executionDay,
              executionHour: 9,
              executionMinute: 0,
            },
          },
        }),
      );
    };

    const proposeIntoExisting = (vault: EligibleVault) =>
      out.push(
        action({
          kind: "create_auto_fund",
          label: `Save into ${vault.name}`,
          summary:
            `Save ${money(amount)} ${cadence.phrase} into ${vault.name}, automatically. ` +
            `Nothing is taken now — the first contribution follows the schedule.`,
          requiresPin: true,
          payload: {
            vaultId: vault.id,
            amount,
            frequency: cadence.frequency,
            executionDay: cadence.executionDay,
            executionHour: 9,
            executionMinute: 0,
          },
        }),
      );

    const proposeChange = (vault: EligibleVault) =>
      out.push(
        action({
          kind: "update_auto_fund",
          label: `Change saving on ${vault.name}`,
          summary:
            `Change the automatic saving on ${vault.name} to ${money(amount)} ${cadence.phrase}. ` +
            `Nothing is taken now — the first contribution follows the schedule.`,
          requiresPin: true,
          payload: {
            scheduleId: vault.scheduleId,
            amount,
            frequency: cadence.frequency,
            executionDay: cadence.executionDay,
          },
        }),
      );

    if (wantsNew || vaults.length === 0) {
      // They said "new", or they have nowhere to save yet. Both unambiguous.
      proposeNewVault();
    } else if (wantsChange) {
      // An edit only ever targets a schedule the words point at. One live schedule is unambiguous;
      // none or several is not, and Fin asks rather than picking one.
      if (withSchedule.length === 1) proposeChange(withSchedule[0]!);
      else if (vaults.length === 1) proposeIntoExisting(vaults[0]!);
    } else if (vaults.length === 1 && !vaults[0]!.scheduleId) {
      // One vault with nothing scheduled: adding a schedule overwrites nothing.
      proposeIntoExisting(vaults[0]!);
    } else {
      /*
       * Genuinely ambiguous: they already save automatically and have not said whether this is a
       * change or a new arrangement.
       *
       * The previous version guessed "change", and guessed wrong — somebody asking to start saving
       * 5,000 a week was offered a button that would have rewritten the schedule on their rent
       * Vault. Offering BOTH is the honest resolution: the customer chooses, which is what a
       * confirmation is for, and nothing is decided on their behalf.
       */
      proposeNewVault();
      if (withSchedule.length === 1) proposeChange(withSchedule[0]!);
    }
  }

  // A savings GOAL is a target with no mechanism. Skipped when a cadence was stated and an Auto
  // Fund was offered above, because the customer asked for the mechanism and offering both would
  // present two buttons for one request.
  const alreadyOfferedAutoFund = out.some(
    (a) =>
      a.kind === "create_auto_fund" ||
      a.kind === "update_auto_fund" ||
      a.kind === "create_vault",
  );
  const wantsGoal = /\b(save|saving|save up|goal|target|put aside|set aside)\b/.test(lower);
  if (wantsGoal && amount !== null && !alreadyOfferedAutoFund) {
    const targetDate = months
      ? new Date(now.getTime() + months * 30.44 * 86_400_000).toISOString().slice(0, 10)
      : null;

    /*
     * Do not offer a goal the customer already has.
     *
     * This is the fix for four identical ₦500,000 goals. Each ask produced a fresh offer because
     * the proposer had no idea what already existed, and the customer reasonably tapped the button
     * each time. Worse, Fin had just explained in the same reply that their existing goals track
     * nothing — and then offered another one exactly like them.
     *
     * When the goal is already recorded the useful thing is a way to actually fund it, which is the
     * Vault branch above. That needs a cadence, so if none was stated nothing is offered here and
     * Fin asks how often instead. An unanswerable question is better than a duplicate record.
     */
    const alreadyRecorded = (input.existingGoals ?? []).some(
      (g) => Math.abs(g.target - amount) < 0.01 && (g.targetDate ?? null) === targetDate,
    );

    /*
     * A savings TARGET should produce something the customer can see.
     *
     * "Help me save ₦500,000" used to offer only a goal — a row in Fin's own planning table that
     * appears nowhere in the app, is linked to nothing, and measures no progress. A customer tapped
     * it, was told "Done", and then reported that nothing was showing in their Vault. They were
     * right: a goal is not a Vault.
     *
     * So the offer is a Vault carrying that target. It appears on the Vault screen, it holds money,
     * and `savedAmount` is real progress. No cadence is needed and no PIN either, because an empty
     * Vault moves nothing — funding it is a separate, gated step the customer takes when ready.
     *
     * Where they already wrote the goal down, `linkGoalId` attaches it to the new Vault so the
     * target they recorded finally has something tracking it.
     */
    const goalNeedingAVault = (input.existingGoals ?? []).find(
      (g) => Math.abs(g.target - amount) < 0.01 && g.vaultId === null,
    );

    out.push(
      action({
        kind: "create_vault",
        label: "Open a Vault for this",
        summary:
          `Open a Vault called ${vaultNameFromMessage(message)} with a ${money(amount)} target` +
          (months ? `, to reach by ${targetDate}` : "") +
          `. It starts empty and nothing is taken today — you add money when you are ready` +
          (goalNeedingAVault ? `, and the goal you already recorded will track against it` : "") +
          `.`,
        requiresPin: false,
        payload: {
          name: vaultNameFromMessage(message),
          targetAmount: amount,
          // Attach the goal they already wrote down, so it starts tracking.
          ...(goalNeedingAVault ? { linkGoalId: goalNeedingAVault.id } : {}),
          /*
           * A goal is created only alongside the Vault, and only with a deadline.
           *
           * Its two functions — progress, and the "fully funded" notification — both read the linked
           * Vault, so an unlinked goal does neither. A date is the one thing it adds that a Vault has
           * no field for, so with no date there is nothing to add and none is created.
           */
          ...(!alreadyRecorded && !goalNeedingAVault && months ? { goal: { targetDate } } : {}),
        },
      }),
    );
  }

  /*
   * Funding a goal that already exists.
   *
   * ## Why this branch is needed at all
   *
   * The branch above needs an AMOUNT and a CADENCE in the message, both parsed from what the customer
   * typed. Asked "do I have any goal?", neither is there — so Fin described the remedy and offered
   * nothing: "to actually move money toward either, you would need a Vault set up with an automatic
   * contribution." True, and it is a thing Fin can now do. Telling somebody what they need while
   * holding the button is the same dead end as sending them to another screen, just more politely
   * worded.
   *
   * The amount does not have to come from the message, because the goal already carries it. So a
   * Vault is offered at the goal's own target, linked to it, which is what makes that goal start
   * tracking.
   *
   * No cadence is invented and no Auto Fund is attached — the customer has not said how often, and
   * guessing that would arrange debits they never asked for. An empty Vault moves nothing, so there is
   * no PIN either. They fund it when they are ready.
   *
   * Constructive only: a delete button is never offered unprompted, which is why removal still needs
   * to be asked for below.
   */
  const alreadyOfferingAVault = out.some((a) => a.kind === "create_vault");
  const mentionsGoals = /\b(goal|goals|target|targets)\b/i.test(lower);

  /*
   * Removal intent is read first, so the funding branch can stand aside for it.
   *
   * Somebody asking to delete their goals does not want two buttons offering to fund them. Worse,
   * the three-action cap meant the Vault offers crowded out the delete buttons they actually asked
   * for — so the request produced fewer of the thing requested.
   */
  const wantsGoalRemoved =
    /\b(delete|remove|clear|cancel|get\s+rid\s+of|take\s+off|drop)\b/i.test(lower) &&
    /\b(goal|goals|target|targets)\b/i.test(lower);

  if (!alreadyOfferingAVault && !wantsGoalRemoved && (mentionsGoals || AUTO_SAVE_INTENT.test(lower))) {
    const unlinked = (input.existingGoals ?? []).filter((g) => g.vaultId === null);
    // Largest first: the goal most worth acting on, and at most two so the reply is not a wall of
    // buttons.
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
   * Removing a savings goal.
   *
   * Offered because Fin created goals that nothing in the app can list or delete — a customer ended
   * up with four identical ₦500,000 records and no way to clear them. One button per goal, never a
   * bulk delete, so nothing is removed that the customer did not look at.
   */
  if (wantsGoalRemoved) {
    const candidates = (input.existingGoals ?? []).filter(
      (g) =>
        // Only a goal with no Vault behind it. A linked goal is the label on real savings: removing
        // it would silently stop the progress figure and the "fully funded" alert on money the
        // customer is actively building.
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

  return out.slice(0, 3);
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

WHERE TWO BUTTONS ARE SHOWN, THEY ARE THE CHOICE. Two options mean the request was genuinely ambiguous — usually between changing what they already save and starting something new — and the customer decides, not you. Name the difference in one short sentence and stop. Do not recommend one, and do not describe the change to an existing arrangement as though they had asked for it.

NEVER SEND THEM TO ANOTHER SCREEN FOR SOMETHING A BUTTON ABOVE DOES. A Vault, a saving schedule, a budget, a goal and a future-dated bill are all set up from here once they confirm. Telling a customer to go and find the Vaults section, when the button to do it is next to your reply, is the failure this was built to remove.`;
}

export const MONEY_MOVEMENT_REFUSAL = `## THIS MESSAGE LOOKS LIKE AN INSTRUCTION TO MOVE MONEY
You cannot move money, and you must not imply that you have or that you will.

Say so in one clause and name where to do it: transfers and adding money are on the Home screen, airtime and data and bills are under Services, and cards are in the Cards tab. Then, if there is something useful you can say about the amount they mentioned — whether it fits their balance, what it would leave them with — say that.

Never ask for a PIN, an account number, a card number or any credential. PulsePay never asks for those in a conversation, and a customer who is asked here has been taught that it is normal.`;
