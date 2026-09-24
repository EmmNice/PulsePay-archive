import { inArray } from "drizzle-orm";
import { cardSettings } from "@workspace/db";

type Executor = { select: (...args: any[]) => any };

export interface RiskThresholds {
  nairaSingleTxn: number;
  nairaDailyCum: number;
  nairaMonthlyCum: number;
  usdSingleTxn: number;
  usdMonthlyCum: number;
}

export const RISK_THRESHOLD_KEYS = {
  nairaSingleTxn: "naira_high_value_single_txn",
  nairaDailyCum: "naira_high_value_daily_cum",
  nairaMonthlyCum: "naira_high_value_monthly_cum",
  usdSingleTxn: "usd_high_value_single_txn",
  usdMonthlyCum: "usd_high_value_monthly_cum",
} as const satisfies Record<keyof RiskThresholds, string>;

export const RISK_THRESHOLD_KEY_LIST: readonly string[] = Object.values(RISK_THRESHOLD_KEYS);

export const DEFAULT_RISK_THRESHOLDS: Readonly<RiskThresholds> = {
  nairaSingleTxn: 500_000,
  nairaDailyCum: 1_000_000,
  nairaMonthlyCum: 5_000_000,
  usdSingleTxn: 500,
  usdMonthlyCum: 5_000,
} as const;

const MIN_THRESHOLD = 1;
const MAX_THRESHOLD = 1_000_000_000;

export function isRiskThresholdKey(key: string): boolean {
  return RISK_THRESHOLD_KEY_LIST.includes(key);
}

export function validateRiskThreshold(
  key: string,
  value: unknown,
): { ok: true } | { ok: false; error: string } {
  if (!isRiskThresholdKey(key)) {
    return { ok: false, error: `"${key}" is not a risk threshold setting.` };
  }
  const parsed = Number.parseFloat(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < MIN_THRESHOLD) {
    return {
      ok: false,
      error: `Must be a positive amount. A threshold of 0 would flag every transaction, not disable the check.`,
    };
  }
  if (parsed > MAX_THRESHOLD) {
    return { ok: false, error: `Implausibly large — check for a stray zero.` };
  }
  return { ok: true };
}

export async function effectiveRiskThresholds(exec: Executor): Promise<RiskThresholds> {
  const merged: RiskThresholds = { ...DEFAULT_RISK_THRESHOLDS };

  try {
    const rows = await exec
      .select({ key: cardSettings.key, value: cardSettings.value })
      .from(cardSettings)
      .where(inArray(cardSettings.key, [...RISK_THRESHOLD_KEY_LIST]));

    const byKey = new Map<string, keyof RiskThresholds>(
      (Object.entries(RISK_THRESHOLD_KEYS) as Array<[keyof RiskThresholds, string]>).map(
        ([field, key]) => [key, field],
      ),
    );

    for (const row of rows as Array<{ key: string; value: string }>) {
      const field = byKey.get(row.key);
      if (!field) continue;
      if (validateRiskThreshold(row.key, row.value).ok) {
        merged[field] = Number.parseFloat(row.value);
      } else {
        console.error(`[Risk] ignoring configured ${row.key}="${row.value}" — failed validation`);
      }
    }
  } catch (err) {
    console.error(
      `[Risk] could not read configured thresholds, using defaults: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return merged;
}
