/**
 * High-value transaction thresholds, set by compliance rather than compiled in.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THESE ARE SETTINGS
 *
 * A risk threshold is a policy judgement that changes with the business, the season and
 * the regulator's current interest. Compiled in, every adjustment is a deploy, so in
 * practice it never gets adjusted — the number stays whatever seemed right the day it was
 * written and slowly stops meaning anything.
 *
 * ── A WARNING ABOUT THE DEFAULTS ─────────────────────────────────────────────
 *
 * The naira defaults below are the values the brief specified, and they are IDENTICAL to
 * Tier 2's own limits (limits.ts: perTransaction ₦100,000, daily ₦200,000):
 *
 *   naira_high_value_single_txn  ₦100,000  ==  TIER_LIMITS[2].perTransaction
 *   naira_high_value_daily_cum   ₦200,000  ==  TIER_LIMITS[2].daily
 *
 * So out of the box, a Tier 2 customer who makes one maximum-size transfer is flagged, and
 * one who uses their full lawful daily allowance is flagged every single day. The threshold
 * fires on entirely compliant behaviour by design, and a queue where most rows are
 * law-abiding power users is a queue that gets ignored — which costs more than having no
 * queue, because it looks like coverage.
 *
 * They are implemented as specified because the threshold is compliance's call, not
 * engineering's. Two things make the consequence survivable:
 *
 *   1. `atTierCeiling` is recorded on every flag (see highValue.ts). An operator can see
 *      at a glance that a flag fired because the customer used the allowance they are
 *      entitled to, rather than because anything unusual happened.
 *   2. These are settings. Raising the naira thresholds above Tier 2's ceiling — ₦500,000
 *      and ₦500,000 were the figures in the earlier brief — takes one admin request and no
 *      deploy.
 *
 * ── WHICH BRIEF WON, AND WHY ─────────────────────────────────────────────────
 *
 * The earlier requirement said "30-day cumulative crossing ₦500,000 or $500". The later one
 * gave the four keys below with different values and a mix of single / daily / monthly
 * windows. They cannot both be defaults, and the later one is explicitly the instruction to
 * make these dynamic, so its keys and values are the defaults and the earlier figures are a
 * setting away. `naira_high_value_monthly_cum` is added so the 30-day naira window the
 * earlier brief asked for still exists — the later list omitted it, and dropping it would
 * have silently removed a monitoring window somebody asked for.
 */

import { inArray } from "drizzle-orm";
import { cardSettings } from "@workspace/db";

type Executor = { select: (...args: any[]) => any };

export interface RiskThresholds {
  /** One naira debit at or above this is high-value. */
  nairaSingleTxn: number;
  /** Rolling 24h naira outflow at or above this is high-value. */
  nairaDailyCum: number;
  /** Rolling 30d naira outflow at or above this is high-value. */
  nairaMonthlyCum: number;
  /** One USD card debit at or above this is high-value. */
  usdSingleTxn: number;
  /** Rolling 30d USD card spend at or above this is high-value. */
  usdMonthlyCum: number;
}

/**
 * Settings keys, exactly as the brief names them, plus the naira monthly window.
 *
 * Stored in `card_settings`, which despite its name is the application settings table —
 * `fx_base_rate`, every card fee and the tier limits already live there. A `system_settings`
 * table would be a second place to look for "what is configured", and the first question
 * during an incident would be which one is authoritative.
 */
export const RISK_THRESHOLD_KEYS = {
  nairaSingleTxn: "naira_high_value_single_txn",
  nairaDailyCum: "naira_high_value_daily_cum",
  nairaMonthlyCum: "naira_high_value_monthly_cum",
  usdSingleTxn: "usd_high_value_single_txn",
  usdMonthlyCum: "usd_high_value_monthly_cum",
} as const satisfies Record<keyof RiskThresholds, string>;

export const RISK_THRESHOLD_KEY_LIST: readonly string[] = Object.values(RISK_THRESHOLD_KEYS);

/** The brief's values, and `nairaMonthlyCum` from the earlier one. */
export const DEFAULT_RISK_THRESHOLDS: Readonly<RiskThresholds> = {
  nairaSingleTxn: 100_000,
  nairaDailyCum: 200_000,
  nairaMonthlyCum: 500_000,
  usdSingleTxn: 100,
  usdMonthlyCum: 250,
} as const;

/**
 * Sanity bounds. Deliberately generous — this is not a regulatory ceiling like
 * REGULATORY_TIER_CEILINGS, because a monitoring threshold cannot make anything unlawful.
 * It only stops a typo: a threshold of 0 would flag every transaction the platform ever
 * processes, and one of ₦1 would do the same.
 */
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
    /*
     * Zero is refused rather than treated as "off". A reader of `amount >= threshold`
     * would see 0 and reasonably expect it to mean "no threshold"; it actually means
     * "flag literally everything", which would bury the queue on the first day.
     */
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

/**
 * The thresholds in force. Read fresh on every call.
 *
 * No cache, matching `effectiveTierLimits` and `getFxConfig`. A cached threshold keeps
 * applying after compliance has changed it, and the moment they change one is the moment
 * they are watching something specific.
 *
 * Never throws. An unreadable settings table falls back to the defaults, which is the safe
 * direction for a monitor: the worst case is flagging at the shipped values rather than
 * flagging nothing at all.
 */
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
      // Re-validated on read, not only on write: a value can reach this table through a
      // hand-run UPDATE or a restored dump, and a 0 that skipped the API would otherwise
      // flag every transaction on the platform.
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
