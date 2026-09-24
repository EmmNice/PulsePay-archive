import { sql } from "drizzle-orm";
import { cardSettings } from "@workspace/db";
import {
  DEFAULT_PROTECTION_CATEGORIES,
  FAILURE_CATEGORIES,
  isFailureCategory,
  type FailureCategory,
} from "./declineReasons.js";

type Executor = { select: (...args: any[]) => any };

export const DEFAULT_FAILED_TXN_FEE_USD = 1.0;

export const DEFAULT_PROTECTION_THRESHOLD = 3;

export const DEFAULT_FREEZE_AFTER_DECLINES = 1;

export const DEFAULT_PROTECTION_WINDOW_HOURS = 24;

export const MAX_FAILED_TXN_FEE_USD = 10;

export interface CardFailurePolicy {
  failedTxnFeeUsd: number;
  threshold: number;
  freezeAfterDeclines: number;
  windowHours: number;
  eligibleCategories: readonly FailureCategory[];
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

export async function cardFailurePolicy(exec: Executor): Promise<CardFailurePolicy> {
  let rows: Array<{ key: string; value: string }> = [];
  try {
    rows = await exec
      .select({ key: cardSettings.key, value: cardSettings.value })
      .from(cardSettings)
      .where(sql`${cardSettings.key} IN (${sql.join(SETTING_KEYS.map((k) => sql`${k}`), sql`, `)})`);
  } catch {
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
      return null;
  }
}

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
