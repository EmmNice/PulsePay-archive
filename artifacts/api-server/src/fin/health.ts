import type { CashFlowPicture } from "./cashflow.js";
import type { RecurringPattern } from "./recurring.js";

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
  score: number;
  explanation: string;
}

export interface HealthIndicator {
  overall: number | null;
  band: "strong" | "steady" | "stretched" | "under-pressure" | "unknown";
  dimensions: Dimension[];
  dimensionsMeasured: number;
  notMeasured: Array<{ key: DimensionKey; label: string; reason: string }>;
  disclosure: string;
}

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
  monthlyIncome: number;
  monthlySpend: number;
  monthlySpendHistory: readonly number[];
  recurring: readonly RecurringPattern[];
  vaultBalance?: number;
}): HealthIndicator {
  const dimensions: Dimension[] = [];
  const notMeasured: HealthIndicator["notMeasured"] = [];

  if (params.monthlyIncome > 0) {
    const ratio = params.monthlySpend / params.monthlyIncome;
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

  if (params.monthlySpendHistory.length >= 2) {
    const mean =
      params.monthlySpendHistory.reduce((a, b) => a + b, 0) / params.monthlySpendHistory.length;
    if (mean > 0) {
      const variance =
        params.monthlySpendHistory.reduce((sum, v) => sum + (v - mean) ** 2, 0) /
        params.monthlySpendHistory.length;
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

  const perDay = params.cashFlow.runRate.perDay;
  if (perDay !== null && perDay > 0) {
    const held = params.cashFlow.balance + (params.vaultBalance ?? 0);
    const daysOfCover = held / perDay;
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

  if (params.monthlyIncome > 0) {
    const committed = params.cashFlow.committed;
    const share = committed / params.monthlyIncome;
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

  const vault = params.vaultBalance ?? 0;
  if (params.monthlyIncome > 0) {
    const rate = vault / params.monthlyIncome;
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

export function weakestDimension(indicator: HealthIndicator): Dimension | null {
  if (!indicator.dimensions.length) return null;
  return indicator.dimensions.reduce((worst, d) => (d.score < worst.score ? d : worst));
}
