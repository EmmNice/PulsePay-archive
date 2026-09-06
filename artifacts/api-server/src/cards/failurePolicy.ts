/**
 * Operator-configured policy for failed card transactions.
 *
 * The fee amount, the freeze threshold, the window it is measured over, and which
 * failure categories count towards it are all admin-editable rather than compiled in.
 * They live in the same `card_settings` table as the FX configuration, so they inherit
 * the existing admin PATCH route, its super-admin gate, its audit log and its
 * validation — rather than introducing a second configuration mechanism.
 *
 * ## Why defaults exist at all
 *
 * `cardFailurePolicy` never throws and never returns a partial policy. A card decline
 * arrives on a webhook, and a webhook handler that cannot read a setting must still be
 * able to record the failure — dropping it would lose a real financial event. So a
 * missing or unparseable setting resolves to the compiled default and says which
 * source it used, exactly as `getFxConfig` does for the exchange rate.
 *
 * The defaults are deliberately the conservative end of each range: the fee applies to
 * the narrowest set of categories, and the threshold is the one PulsePay's product rules
 * specify rather than something lower.
 */

import { sql } from "drizzle-orm";
import { cardSettings } from "@workspace/db";
import {
  DEFAULT_PROTECTION_CATEGORIES,
  FAILURE_CATEGORIES,
  isFailureCategory,
  type FailureCategory,
} from "./declineReasons.js";

// Declared below the imports so the two escalation defaults sit together; see their docs.

type Executor = { select: (...args: any[]) => any };

/** Customer-facing fee for a confirmed-billable failed card transaction, in USD. */
export const DEFAULT_FAILED_TXN_FEE_USD = 1.0;

/**
 * Consecutive protection-eligible declines that escalate a card to ADMIN REVIEW.
 *
 * Was the freeze threshold; the freeze now happens on the first decline (see
 * `DEFAULT_FREEZE_AFTER_DECLINES`) and this is the second, higher escalation.
 *
 * It is deliberately NOT auto-termination. A frozen card still attracts the maintenance fee
 * — `MAINTENANCE_ELIGIBLE_STATUSES` includes `frozen`, a terminated card is excluded — so
 * terminating on the third decline would destroy the recurring revenue on that card to avoid
 * declines PulsePay already nets a margin on, and would take the stored PAN and the
 * customer's merchant tokens with it. Freezing already stops the retry loop, which is the
 * actual harm. A human decides whether anything further is warranted.
 */
export const DEFAULT_PROTECTION_THRESHOLD = 3;

/**
 * Consecutive protection-eligible declines before the card is frozen. **One.**
 *
 * The protection exists to stop a merchant retrying a subscription against an empty card,
 * and every retry costs a provider decline fee. Waiting for a third strike means paying for
 * two declines that were entirely predictable after the first — the balance was empty and
 * nothing about it changed.
 *
 * Safe to be this aggressive only because of what counts: `DEFAULT_PROTECTION_CATEGORIES` is
 * `INSUFFICIENT_FUNDS` alone. A timeout, an unsupported merchant, a mistyped CVV and a fraud
 * decline do not reach this, so PulsePay's own outages cannot freeze a customer's card. That
 * scoping is what makes freeze-on-first a protection rather than a hair trigger.
 *
 * Reversible, and the customer is told: the freeze clears when they top up, and the
 * notification says so.
 */
export const DEFAULT_FREEZE_AFTER_DECLINES = 1;

/**
 * The rolling window the threshold is measured over, in hours.
 *
 * 24 hours. Three billable declines in a day is a pattern; three over six months is
 * ordinary life, and freezing a card for that would be punishing normal use.
 */
export const DEFAULT_PROTECTION_WINDOW_HOURS = 24;

/**
 * An upper bound on the configurable fee, in USD.
 *
 * Not a business rule — a guard against a slipped decimal. `100` typed where `1.00` was
 * meant would otherwise charge a customer a hundred dollars for a declined payment, and
 * the admin route would accept it because the value is numerically valid. The same
 * reasoning as the FX rate's bounds.
 */
export const MAX_FAILED_TXN_FEE_USD = 10;

export interface CardFailurePolicy {
  /** Customer-facing fee for a confirmed-billable failure, in USD. */
  failedTxnFeeUsd: number;
  /** Consecutive eligible declines that escalate the card to admin review. */
  threshold: number;
  /** Consecutive eligible declines that freeze the card. One, by default. */
  freezeAfterDeclines: number;
  /** The rolling window, in hours. */
  windowHours: number;
  /** Which categories contribute to the counter. */
  eligibleCategories: readonly FailureCategory[];
  /** Where each value came from. Diagnostic — never a guess presented as fact. */
  source: {
    fee: "operator" | "fallback";
    threshold: "operator" | "fallback";
    freezeAfter: "operator" | "fallback";
    window: "operator" | "fallback";
    categories: "operator" | "fallback";
  };
}

const SETTING_KEYS = [
  "card_failed_txn_fee_usd",
  "card_failure_protection_threshold",
  "card_failure_freeze_after_declines",
  "card_failure_protection_window_hours",
  "card_failure_protection_categories",
] as const;

/**
 * Read the policy. Never throws.
 *
 * One query for all four keys, matching `getFxConfig`'s shape so the two readers behave
 * identically under a missing table or an unreachable database.
 */
export async function cardFailurePolicy(exec: Executor): Promise<CardFailurePolicy> {
  let rows: Array<{ key: string; value: string }> = [];
  try {
    rows = await exec
      .select({ key: cardSettings.key, value: cardSettings.value })
      .from(cardSettings)
      .where(sql`${cardSettings.key} IN (${sql.join(SETTING_KEYS.map((k) => sql`${k}`), sql`, `)})`);
  } catch {
    // A card decline must still be recordable when the settings cannot be read.
    rows = [];
  }

  const get = (key: string): string | undefined =>
    rows.find((r) => r.key === key)?.value?.trim() || undefined;

  const feeRaw = parseNonNegative(get("card_failed_txn_fee_usd"));
  const fee = feeRaw !== null && feeRaw <= MAX_FAILED_TXN_FEE_USD ? feeRaw : null;

  const thresholdRaw = parsePositiveInt(get("card_failure_protection_threshold"));
  const freezeAfterRaw = parsePositiveInt(get("card_failure_freeze_after_declines"));
  const windowRaw = parsePositiveInt(get("card_failure_protection_window_hours"));
  const categoriesRaw = parseCategories(get("card_failure_protection_categories"));

  return {
    failedTxnFeeUsd: fee ?? DEFAULT_FAILED_TXN_FEE_USD,
    threshold: thresholdRaw ?? DEFAULT_PROTECTION_THRESHOLD,
    freezeAfterDeclines: freezeAfterRaw ?? DEFAULT_FREEZE_AFTER_DECLINES,
    windowHours: windowRaw ?? DEFAULT_PROTECTION_WINDOW_HOURS,
    eligibleCategories: categoriesRaw ?? DEFAULT_PROTECTION_CATEGORIES,
    source: {
      fee: fee !== null ? "operator" : "fallback",
      threshold: thresholdRaw !== null ? "operator" : "fallback",
      freezeAfter: freezeAfterRaw !== null ? "operator" : "fallback",
      window: windowRaw !== null ? "operator" : "fallback",
      categories: categoriesRaw !== null ? "operator" : "fallback",
    },
  };
}

/**
 * Zero is a legal fee — it is how an operator turns the charge off without editing code
 * — so this accepts it while rejecting negatives and non-numbers.
 */
function parseNonNegative(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Parse the eligible-category list.
 *
 * An empty list is legal and meaningful: it disables the threshold freeze entirely while
 * leaving failure recording and the fee intact. Unknown names are dropped rather than
 * failing the whole list, but a list that contained *only* unknown names returns null so
 * the caller falls back to the default — silently disabling the protection because of a
 * typo would be worse than ignoring the setting.
 */
function parseCategories(raw: string | undefined): readonly FailureCategory[] | null {
  if (raw === undefined) return null;
  if (raw.toLowerCase() === "none") return [];

  const pieces = raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (pieces.length === 0) return null;

  const valid = pieces.filter(isFailureCategory);
  if (valid.length === 0) {
    console.error(
      `[CardFailurePolicy] card_failure_protection_categories named no known category ` +
        `(${pieces.join(", ")}) — using the default [${DEFAULT_PROTECTION_CATEGORIES.join(", ")}]. ` +
        `Valid values: ${FAILURE_CATEGORIES.join(", ")}, or "none".`,
    );
    return null;
  }
  if (valid.length !== pieces.length) {
    const dropped = pieces.filter((p) => !isFailureCategory(p));
    console.error(
      `[CardFailurePolicy] ignoring unknown failure categories: ${dropped.join(", ")}`,
    );
  }
  return valid;
}

/**
 * Validate one of these settings for the admin route.
 *
 * Called from `validateFxSetting`, which is the single validation gate the admin PATCH
 * route uses. Returning `{ ok: false }` there produces a 400 with this message, so the
 * wording is written for the person typing into the admin panel.
 */
export function validateFailureSetting(
  key: string,
  value: string,
): { ok: boolean; error?: string } | null {
  switch (key) {
    case "card_failed_txn_fee_usd": {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        return { ok: false, error: "The failed-transaction fee must be a number of 0 or more (0 disables it)." };
      }
      if (n > MAX_FAILED_TXN_FEE_USD) {
        return {
          ok: false,
          error: `The failed-transaction fee cannot exceed $${MAX_FAILED_TXN_FEE_USD}. Did you mean ${(n / 100).toFixed(2)}?`,
        };
      }
      return { ok: true };
    }
    case "card_failure_protection_threshold": {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) {
        return { ok: false, error: "The protection threshold must be a whole number of 1 or more." };
      }
      if (n > 50) {
        return { ok: false, error: "A threshold above 50 would never trigger in practice." };
      }
      return { ok: true };
    }
    case "card_failure_freeze_after_declines": {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) {
        return {
          ok: false,
          error: "The freeze threshold must be a whole number of 1 or more. 1 freezes on the first decline.",
        };
      }
      /*
       * Capped BELOW the review threshold's cap on purpose. A freeze threshold higher than the
       * review threshold would escalate a card to a human before it was ever frozen, which
       * inverts the two escalations — the review exists for cards the freeze did not settle.
       */
      if (n > 10) {
        return {
          ok: false,
          error: "Freezing only after more than 10 declines would mean paying for 10 avoidable decline fees.",
        };
      }
      return { ok: true };
    }
    case "card_failure_protection_window_hours": {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) {
        return { ok: false, error: "The protection window must be a whole number of hours, 1 or more." };
      }
      if (n > 24 * 90) {
        return { ok: false, error: "A window longer than 90 days would freeze cards for long-past failures." };
      }
      return { ok: true };
    }
    case "card_failure_protection_categories": {
      if (value.trim().toLowerCase() === "none") return { ok: true };
      const pieces = value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
      if (pieces.length === 0) {
        return {
          ok: false,
          error: `Give a comma-separated list of ${FAILURE_CATEGORIES.join(", ")}, or "none" to disable the freeze.`,
        };
      }
      const unknown = pieces.filter((p) => !isFailureCategory(p));
      if (unknown.length > 0) {
        return {
          ok: false,
          error: `Unknown categories: ${unknown.join(", ")}. Valid: ${FAILURE_CATEGORIES.join(", ")}.`,
        };
      }
      return { ok: true };
    }
    default:
      // Not one of ours — let the caller carry on to its own cases.
      return null;
  }
}

/** The seed rows, for the migration. */
export const FAILURE_SETTING_SEEDS: ReadonlyArray<{
  key: string;
  value: string;
  description: string;
}> = [
  {
    key: "card_failed_txn_fee_usd",
    value: String(DEFAULT_FAILED_TXN_FEE_USD.toFixed(2)),
    description: "Customer fee (USD) for a failed card transaction Swerv confirms is billable. 0 disables it.",
  },
  {
    key: "card_failure_freeze_after_declines",
    value: String(DEFAULT_FREEZE_AFTER_DECLINES),
    description:
      "Consecutive funding declines before the card is frozen. 1 stops a merchant retrying against an empty card immediately.",
  },
  {
    key: "card_failure_protection_threshold",
    value: String(DEFAULT_PROTECTION_THRESHOLD),
    description:
      "Consecutive funding declines that escalate the card to admin review. Also the rolling-window count that triggers a freeze.",
  },
  {
    key: "card_failure_protection_window_hours",
    value: String(DEFAULT_PROTECTION_WINDOW_HOURS),
    description: "Rolling window (hours) over which eligible billable card failures are counted.",
  },
  {
    key: "card_failure_protection_categories",
    value: DEFAULT_PROTECTION_CATEGORIES.join(","),
    description:
      'Failure categories counting towards the freeze threshold. Comma-separated, or "none" to disable.',
  },
];
