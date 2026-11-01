/*
 * Fin's financial intelligence, assembled for one message: profile.ts (sourced figures), planner.ts
 * (calculations and gaps), knowledge/ (curated facts), brief.ts (prompt section and fallback),
 * truth.ts (reply check) and routing.ts (model choice). All pure apart from the route's inputs, so it
 * runs the same in the chat route, the tests and the benchmark.
 */

import type { FinancialContext } from "../../ai/prompts/fin.js";
import type { StoredDebt } from "../debts.js";
import { renderBriefForPrompt } from "./brief.js";
import { planForMessage, type PlanningBrief } from "./planner.js";
import { buildFinancialProfile, type FinancialProfile } from "./profile.js";

export interface FinIntelligence {
  profile: FinancialProfile;
  brief: PlanningBrief;
  promptSection: string;
}

export function prepareFinIntelligence(params: {
  message: string;
  context: FinancialContext;
  statedMonthlyIncome?: number | null;
  debts?: readonly StoredDebt[];
  now?: Date;
}): FinIntelligence {
  const profile = buildFinancialProfile(params.context, {
    statedMonthlyIncome: params.statedMonthlyIncome ?? null,
    debts: params.debts ?? [],
  });
  const brief = planForMessage(params.message, profile, { now: params.now });
  return { profile, brief, promptSection: renderBriefForPrompt(brief) };
}

export type { PlanningBrief } from "./planner.js";
export type { FinancialProfile } from "./profile.js";
