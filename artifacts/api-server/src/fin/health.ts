/**
 * A financial health indicator, with its workings shown.
 *
 * ## This is not a credit score, and the difference is not cosmetic
 *
 * A credit score is produced by a licensed bureau from data PulsePay does not hold, and it
 * affects whether somebody can borrow. A number out of 100 on a fintech dashboard next to
 * the word "score" will be read as one anyway — and a customer who believes their credit
 * is fine because an app said 82 has been actively misled about something that matters.
 *
 * So: it is named an indicator, it is labelled as PulsePay's own, and
 * `INDICATOR_DISCLOSURE` travels with the figure into the prompt rather than living in a
 * comment where the model cannot see it.
 *
 * ## Why every dimension carries its own reason and evidence
 *
 * "Your financial health is 64/100" is not useful. It cannot be argued with, acted on, or
 * checked. What is useful is *which part is weak and by how much*, so each dimension
 * returns its own score, the sentence explaining it, and the figures it was computed
 * from. Fin can then say what to do about the weakest one instead of announcing a total.
 *
 * ## Dimensions are skipped, not defaulted
 *
 * A customer with three weeks of history has no measurable savings rate. Scoring that as
 * zero would report someone as unhealthy for being new, and defaulting it to the middle
 * would invent evidence. An unmeasurable dimension is left out and the overall figure is
 * averaged over what was actually measured, with `dimensionsMeasured` stating how many
 * that was — so a thin indicator is visibly thin.
 */

import type { CashFlowPicture } from "./cashflow.js";
import type { RecurringPattern } from "./recurring.js";

/** Travels with the figure, all the way into the prompt. */
export const INDICATOR_DISCLOSURE =
  "This is PulsePay's own financial health indicator, calculated from activity in this " +
  "account. It is not a credit score, not a credit assessment, and not financial advice.";

export type DimensionKey =
  | "spending-vs-income"
  | "spending-consistency"
  | "buffer"
  | "commitment-burden"
  | "savings-progress";

export interface Dimension {
  key: DimensionKey;
  label: string;
  /** 0–100. */
  score: number;
  /** One sentence, naming the figures it came from. */
  explanation: string;
}

export interface HealthIndicator {
  /** 0–100, the mean of the dimensions that could be measured. `null` if none could. */
  overall: number | null;
  band: "strong" | "steady" | "stretched" | "under-pressure" | "unknown";
  dimensions: Dimension[];
  dimensionsMeasured: number;
  /** Dimensions that could not be measured, and why. Stated, never scored as zero. */
  notMeasured: Array<{ key: DimensionKey; label: string; reason: string }>;
  disclosure: string;
}

/** Bounded, rounded, and never NaN — a score is shown to a customer. */
function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function money(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function bandFor(overall: number | null): HealthIndicator["band"] {
  if (overall === null) return "unknown";
  if (overall >= 75) return "strong";
  if (overall >= 55) return "steady";
  if (overall >= 35) return "stretched";
  return "under-pressure";
}

export function buildHealthIndicator(params: {
  cashFlow: CashFlowPicture;
  /** Monthly income and spending over a COMPLETE period, so the ratio is comparable. */
  monthlyIncome: number;
  monthlySpend: number;
  /** Spend per completed month, for measuring consistency. Needs at least two. */
  monthlySpendHistory: readonly number[];
  recurring: readonly RecurringPattern[];
  /** Total currently held in vaults, if any. */
  vaultBalance?: number;
}): HealthIndicator {
  const dimensions: Dimension[] = [];
  const notMeasured: HealthIndicator["notMeasured"] = [];

  /* ── Spending against income ─────────────────────────────────────────────── */
  if (params.monthlyIncome > 0) {
    const ratio = params.monthlySpend / params.monthlyIncome;
    /*
     * Spending 60% of income or less scores full marks; spending everything scores zero.
     * The floor is 60% rather than 0% deliberately — nobody spends nothing, and a scale
     * that rewards the impossible tells everybody they are failing.
     */
    const score = clamp(((1 - ratio) / 0.4) * 100);
    dimensions.push({
      key: "spending-vs-income",
      label: "Spending against income",
      score,
      explanation:
        `Spending ${money(params.monthlySpend)} against ${money(params.monthlyIncome)} ` +
        `received, which is ${Math.round(ratio * 100)}% of what came in.`,
    });
  } else {
    notMeasured.push({
      key: "spending-vs-income",
      label: "Spending against income",
      reason: "No money coming into this account in the period measured.",
    });
  }

  /* ── Consistency ─────────────────────────────────────────────────────────── */
  if (params.monthlySpendHistory.length >= 2) {
    const mean =
      params.monthlySpendHistory.reduce((a, b) => a + b, 0) / params.monthlySpendHistory.length;
    if (mean > 0) {
      const variance =
        params.monthlySpendHistory.reduce((sum, v) => sum + (v - mean) ** 2, 0) /
        params.monthlySpendHistory.length;
      // Coefficient of variation: spread relative to size, so a customer who spends
      // ₦500,000 a month is not marked down for varying by more naira than one who
      // spends ₦50,000.
      const cv = Math.sqrt(variance) / mean;
      dimensions.push({
        key: "spending-consistency",
        label: "How steady spending is",
        score: clamp((1 - cv / 0.5) * 100),
        explanation:
          `Monthly spending has averaged ${money(mean)} and varies by about ` +
          `${Math.round(cv * 100)}% month to month.`,
      });
    } else {
      notMeasured.push({
        key: "spending-consistency",
        label: "How steady spending is",
        reason: "No spending recorded in the months measured.",
      });
    }
  } else {
    notMeasured.push({
      key: "spending-consistency",
      label: "How steady spending is",
      reason: "Needs at least two completed months of history.",
    });
  }

  /* ── Buffer ──────────────────────────────────────────────────────────────── */
  const perDay = params.cashFlow.runRate.perDay;
  if (perDay !== null && perDay > 0) {
    const held = params.cashFlow.balance + (params.vaultBalance ?? 0);
    // Against the ALL-IN rate. Measuring cover against a trimmed rate reported 316 days for
    // a customer with 34, because the trimming had removed their rent.
    const daysOfCover = held / perDay;
    // 60 days of ordinary spending is full marks. Not the "three to six months" of
    // personal-finance advice: that is a target to work towards, and scoring against it
    // would give almost every customer a near-zero on a dimension they cannot move
    // quickly. This measures resilience, not virtue.
    dimensions.push({
      key: "buffer",
      label: "How long the balance would last",
      score: clamp((daysOfCover / 60) * 100),
      explanation:
        `${money(held)} available against average spending of ${money(perDay)} a day, ` +
        `about ${Math.round(daysOfCover)} days of cover.`,
    });
  } else {
    notMeasured.push({
      key: "buffer",
      label: "How long the balance would last",
      reason:
        perDay === null
          ? "Needs at least two weeks of spending history to measure a daily rate."
          : "No ordinary spending recorded, so there is no rate to measure cover against.",
    });
  }

  /* ── Commitment burden ───────────────────────────────────────────────────── */
  if (params.monthlyIncome > 0) {
    const committed = params.cashFlow.committed;
    const share = committed / params.monthlyIncome;
    // A third of income committed scores zero; nothing committed scores full marks.
    dimensions.push({
      key: "commitment-burden",
      label: "Weight of scheduled payments",
      score: clamp((1 - share / 0.33) * 100),
      explanation:
        committed > 0
          ? `${money(committed)} of scheduled payments against ${money(params.monthlyIncome)} ` +
            `received, about ${Math.round(share * 100)}% of income.`
          : "No scheduled payments due in the period ahead.",
    });
  } else {
    notMeasured.push({
      key: "commitment-burden",
      label: "Weight of scheduled payments",
      reason: "Needs income in the period to compare commitments against.",
    });
  }

  /* ── Savings progress ────────────────────────────────────────────────────── */
  const vault = params.vaultBalance ?? 0;
  if (params.monthlyIncome > 0) {
    const rate = vault / params.monthlyIncome;
    // A month's income set aside is full marks on this dimension.
    dimensions.push({
      key: "savings-progress",
      label: "Money set aside",
      score: clamp(rate * 100),
      explanation:
        vault > 0
          ? `${money(vault)} held in Vault, about ${Math.round(rate * 100)}% of a month's income.`
          : "Nothing currently set aside in Vault.",
    });
  } else {
    notMeasured.push({
      key: "savings-progress",
      label: "Money set aside",
      reason: "Needs income in the period to measure savings against.",
    });
  }

  const overall = dimensions.length
    ? clamp(dimensions.reduce((sum, d) => sum + d.score, 0) / dimensions.length)
    : null;

  return {
    overall,
    band: bandFor(overall),
    dimensions,
    dimensionsMeasured: dimensions.length,
    notMeasured,
    disclosure: INDICATOR_DISCLOSURE,
  };
}

/** The weakest measured dimension — what Fin should talk about instead of the total. */
export function weakestDimension(indicator: HealthIndicator): Dimension | null {
  if (!indicator.dimensions.length) return null;
  return indicator.dimensions.reduce((worst, d) => (d.score < worst.score ? d : worst));
}
