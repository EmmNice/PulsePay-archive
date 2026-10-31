/*
 * Which model answers a Fin turn.
 *
 * Planning, debt, tax and knowledge questions go to the reasoning model. Short look-ups ("what's my
 * balance", "how much did I spend on data") can go to a faster, cheaper model when one is configured.
 * The choice of models is set by environment, and the defaults follow the benchmark results recorded
 * in fin/intelligence/benchmark/RESULTS.md: change them only with a new benchmark run.
 */

import type { PlanningBrief } from "./planner.js";

export type FinRoute = "reasoning" | "fast";

export interface FinModelChoice {
  route: FinRoute;
  /** A Bedrock model id to use instead of the configured Fin model, or undefined for the default. */
  model: string | undefined;
}

export function chooseFinRoute(message: string, brief: PlanningBrief | null): FinRoute {
  if (brief && (brief.intents.length || brief.knowledge.length)) return "reasoning";
  const text = String(message ?? "").trim();
  if (text.length > 160) return "reasoning";
  if (/\b(?:why|should|plan|advice|advise|recommend|better|compare|explain|help me|what if|how can i)\b/i.test(text)) return "reasoning";
  return "fast";
}

export function chooseFinModel(message: string, brief: PlanningBrief | null, env: NodeJS.ProcessEnv = process.env): FinModelChoice {
  const route = chooseFinRoute(message, brief);
  const configured = route === "fast" ? env.FIN_FAST_MODEL : env.FIN_REASONING_MODEL;
  return { route, model: configured?.trim() || undefined };
}
