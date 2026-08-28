/**
 * What Fin is allowed to remember, and how it is cleaned. No database.
 *
 * ## Why this is split from memory.ts
 *
 * `ai/finContext.ts` needs `statedMonthlyIncome` to prefer a customer's stated income over
 * what happened to arrive in this wallet. Importing it from the module that also holds the
 * queries dragged `../db.js` into the context builder, and that builder is deliberately pure:
 * it is tested with plain objects and no database, and `render-fin-prompt.mjs` renders a
 * prompt without one. The first test that imported it after the change failed with
 * "No database configured", which is the design telling on itself.
 *
 * So the allowlist, the sanitiser and the accessors live here, and `memory.ts` holds the
 * reads and writes. A useful side effect: the sanitiser is the part most worth testing
 * exhaustively, and it no longer needs a Postgres to test.
 */

/**
 * The complete set of things Fin may remember.
 *
 * Each one exists because the LEDGER CANNOT SUPPLY IT. That is the test for adding another:
 * if the answer is computable from transactions, it does not belong here.
 */
export const MEMORY_KINDS = {
  /**
   * Monthly income, as the customer states it.
   *
   * PulsePay only knows what arrived in this wallet. For a great many Nigerian customers
   * that is a fraction of what they earn — salary paid to a different bank, cash income,
   * money in a second account. Every savings plan and affordability judgement depends on
   * income, and without this Fin has to either refuse or quietly substitute wallet inflow
   * for earnings, which produces confident nonsense.
   */
  monthly_income: {
    label: "Monthly income",
    kind: "amount" as const,
  },
  /**
   * What the customer says matters to them, in their own words.
   *
   * One short sentence: "saving for school fees in January", "trying to cut down on data".
   * It changes which advice is relevant, and there is nowhere in the schema that could
   * possibly infer it.
   */
  priority: {
    label: "What you are working towards",
    kind: "text" as const,
  },
} as const;

export type MemoryKind = keyof typeof MEMORY_KINDS;

/** The longest a remembered sentence may be. */
export const MAX_TEXT_LENGTH = 160;

export interface MemoryEntry {
  kind: MemoryKind;
  label: string;
  /** The stored value, already sanitised. Numbers are returned as numbers. */
  value: string | number;
  updatedAt: string;
}

export class MemoryInputError extends Error {}

export function isMemoryKind(value: string): value is MemoryKind {
  return Object.prototype.hasOwnProperty.call(MEMORY_KINDS, value);
}

/**
 * Reduce a remembered sentence to something safe to replay into a prompt forever.
 *
 * Stricter than the counterparty sanitiser, and deliberately so: a counterparty label is
 * built by our own code from a database row, whereas this is text a customer typed which
 * will be sent to a model on every future turn. The cost of being strict is that somebody's
 * phrasing gets trimmed. The cost of being permissive is a durable injection vector and a
 * standing invitation to paste an account number into the system prompt.
 */
export function sanitiseMemoryText(raw: string): string {
  let value = String(raw ?? "")
    // One line. Newlines are how a paragraph is smuggled into a field meant for a sentence,
    // and they are also how prompt structure is imitated.
    .replace(/[\r\n\t]+/g, " ")
    // The characters Fin is itself forbidden from writing. There is no reason for a customer
    // to need markdown or angle brackets in a one-line note, and every reason not to replay
    // them into a prompt.
    .replace(/[*`<>#|\\]/g, "")
    // Digit runs of seven or more: account numbers, phone numbers, BVNs, NINs, card
    // fragments. Shorter runs survive, so "school fees in 2027" and "cut data by 5000" work.
    .replace(/\d{7,}/g, "")
    .replace(/\S+@\S+/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (value.length > MAX_TEXT_LENGTH) value = `${value.slice(0, MAX_TEXT_LENGTH).trim()}…`;
  return value;
}


/**
 * The stated monthly income, when there is one.
 *
 * Lives here rather than in `memory.ts` because `ai/finContext.ts` uses it, and that module
 * must not acquire a database import — see this file's docblock.
 */
export function statedMonthlyIncome(entries: readonly MemoryEntry[]): number | null {
  const found = entries.find((e) => e.kind === "monthly_income");
  return found ? Number(found.value) || null : null;
}
