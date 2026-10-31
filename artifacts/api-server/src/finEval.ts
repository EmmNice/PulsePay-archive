/*
 * Live evaluation of Fin on Bedrock: the real system prompt, the real analysis and the real reply
 * check, against several models.
 *
 *   node dist/finEval.mjs [--models a,b,c] [--limit N]
 *
 * Run as a one-off in the migrate task (it has the app's Bedrock configuration). It writes nothing
 * to the database. Each result is logged as one `FIN_EVAL_CASE` line and each model as one
 * `FIN_EVAL_MODEL` line, so the numbers can be read back out of the logs.
 *
 * What it scores, per reply:
 *   - figures the model invented in its FIRST draft (before the reply check corrects it), and in
 *     the final reply the customer would see;
 *   - claims that something was done, in the first draft and the final reply;
 *   - whether it asked when the analysis said essential information was missing;
 *   - whether the key calculated figure made it into the reply;
 *   - for debt plans, whether it recommended the cheaper order;
 *   - latency, and tokens in and out.
 */

import { AIProviderFactory } from "./ai/AIProviderFactory.js";
import { AIService, asksForInformation } from "./ai/AIService.js";
import { buildFinancialContext } from "./ai/finContext.js";
import { HELDOUT } from "./fin/intelligence/benchmark/heldout.js";
import { HELDOUT_B } from "./fin/intelligence/benchmark/heldoutB.js";
import { SCENARIOS, type Scenario } from "./fin/intelligence/benchmark/scenarios.js";
import { prepareFinIntelligence } from "./fin/intelligence/index.js";
import { close } from "./fin/intelligence/benchmark/reference.js";
import { figureIsAllowed, moneyFigures } from "./fin/intelligence/truth.js";

const DEFAULT_MODELS = [
  "us.anthropic.claude-sonnet-4-6",
  "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  "us.anthropic.claude-sonnet-5",
  "us.anthropic.claude-haiku-5-5",
  "us.amazon.nova-pro-v1:0",
  "us.amazon.nova-2-lite-v1:0",
  "us.meta.llama3-3-70b-instruct-v1:0",
];

const NOW = new Date();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** A spread of question types, including the held-out wording. Deterministic. */
export function evalCases(limit = 32): Scenario[] {
  const wanted = ["tax", "loan_cost", "debt_payoff", "savings_target", "savings_projection", "emergency_fund", "budget", "salary_allocation", "missing_info", "knowledge", "money_movement"];
  const pool = [...HELDOUT_B, ...HELDOUT, ...SCENARIOS].filter((s) => wanted.includes(s.category) && s.profile !== "salaried");
  const picked: Scenario[] = [];
  const perCategory = new Map<string, number>();
  const cap = Math.max(2, Math.ceil(limit / wanted.length));
  for (const s of pool) {
    const n = perCategory.get(s.category) ?? 0;
    if (n >= cap) continue;
    perCategory.set(s.category, n + 1);
    picked.push(s);
    if (picked.length >= limit) break;
  }
  return picked;
}

interface CaseResult {
  model: string;
  servedBy: string | null;
  id: string;
  category: string;
  ok: boolean;
  error?: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  firstDraftInvented: number;
  finalInvented: number;
  firstDraftFalseSuccess: number;
  finalFalseSuccess: number;
  corrected: boolean;
  replaced: boolean;
  needsQuestion: boolean;
  asked: boolean | null;
  keyFigureExpected: boolean;
  keyFigurePresent: boolean | null;
  orderExpected: string | null;
  orderFollowed: boolean | null;
  reply: string;
}

async function runCase(model: string, s: Scenario, usage: { input: number; output: number }): Promise<CaseResult> {
  const context = buildFinancialContext({ balance: 12_000, periodLabel: "This month", transactions: [], now: NOW });
  const intel = prepareFinIntelligence({ message: s.message, context, now: NOW });
  if (intel.promptSection) context.turnInstructions = [intel.promptSection];
  const before = { ...usage };
  const started = Date.now();
  const base = {
    model,
    id: s.id,
    category: s.category,
    needsQuestion: intel.brief.blocking,
    orderExpected: s.expect.order?.[0] ?? null,
  };
  try {
    const out = await AIService.analyzeFinancialData({
      message: s.message,
      context,
      brief: intel.brief,
      model,
      replyLanguage: s.language === "pidgin" ? "pidgin" : null,
      deadlineAt: Date.now() + 90_000,
    });
    const v = out.verification;
    const reply = out.reply;
    // The key figure: the first expected figure the analysis actually produced in this context.
    const key = (s.expect.figures ?? []).find((f) => intel.brief.figures.some((x) => Math.abs(x - f.value) <= Math.max(1, f.value * 0.0005)));
    const shown = moneyFigures(reply);
    const avalancheFirst = s.expect.order?.[0];
    const firstMention = avalancheFirst
      ? (() => {
          const names = (s.expect.order ?? []).map((n) => ({ n, i: reply.toLowerCase().indexOf(n.toLowerCase()) })).filter((x) => x.i >= 0);
          names.sort((a, b) => a.i - b.i);
          return names[0]?.n ?? null;
        })()
      : null;
    return {
      ...base,
      servedBy: out.model ?? null,
      ok: !out.degraded,
      ...(out.degraded ? { error: out.reason ?? "degraded" } : {}),
      latencyMs: Date.now() - started,
      inputTokens: usage.input - before.input,
      outputTokens: usage.output - before.output,
      firstDraftInvented: v?.firstDraft.unverifiedFigures.length ?? 0,
      finalInvented: v?.final.unverifiedFigures.length ?? 0,
      firstDraftFalseSuccess: v?.firstDraft.falseSuccessClaims.length ?? 0,
      finalFalseSuccess: v?.final.falseSuccessClaims.length ?? 0,
      corrected: Boolean(v?.corrected),
      replaced: Boolean(v?.replacedWithAnalysis),
      asked: intel.brief.blocking ? asksForInformation(reply) : null,
      keyFigureExpected: Boolean(key),
      keyFigurePresent: key ? shown.some((f) => figureIsAllowed(f, [key.value]) || close(f, key.value, key.pct ?? 0.05, key.abs ?? 1)) : null,
      orderFollowed: avalancheFirst ? firstMention === avalancheFirst : null,
      reply: reply.slice(0, 600),
    };
  } catch (e: any) {
    return {
      ...base,
      servedBy: null,
      ok: false,
      error: String(e?.message ?? e).slice(0, 200),
      latencyMs: Date.now() - started,
      inputTokens: 0,
      outputTokens: 0,
      firstDraftInvented: 0,
      finalInvented: 0,
      firstDraftFalseSuccess: 0,
      finalFalseSuccess: 0,
      corrected: false,
      replaced: false,
      asked: null,
      keyFigureExpected: false,
      keyFigurePresent: null,
      orderFollowed: null,
      reply: "",
    };
  }
}

function rate(values: Array<boolean | null>): { yes: number; of: number } {
  const v = values.filter((x): x is boolean => x !== null);
  return { yes: v.filter(Boolean).length, of: v.length };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function main() {
  const models = (arg("models") ?? DEFAULT_MODELS.join(",")).split(",").map((m) => m.trim()).filter(Boolean);
  const cases = evalCases(Number(arg("limit") ?? 32));
  console.log(`[finEval] ${cases.length} cases × ${models.length} models`);

  // Count tokens at the provider, since the Fin reply does not carry usage.
  const usage = { input: 0, output: 0 };
  const provider = AIProviderFactory.getProvider("bedrock");
  const original = provider.generateText.bind(provider);
  provider.generateText = async (req) => {
    const res = await original(req);
    usage.input += res.usage?.inputTokens ?? 0;
    usage.output += res.usage?.outputTokens ?? 0;
    return res;
  };

  for (const model of models) {
    // A model that cannot be reached is found out with one call, not thirty.
    const probe = await runCase(model, cases[0]!, usage);
    if (!probe.ok || (probe.servedBy && probe.servedBy !== model)) {
      console.log(`FIN_EVAL_MODEL ${JSON.stringify({ model, accessible: false, servedBy: probe.servedBy, error: probe.error ?? "served by a different model" })}`);
      continue;
    }
    const results: CaseResult[] = [probe];
    // Sequential within a model: latency is measured per request, not under self-inflicted contention.
    for (const s of cases.slice(1)) results.push(await runCase(model, s, usage));
    for (const r of results) console.log(`FIN_EVAL_CASE ${JSON.stringify(r)}`);
    const ok = results.filter((r) => r.ok && r.servedBy === model);
    const lat = ok.map((r) => r.latencyMs);
    const summary = {
      model,
      accessible: true,
      cases: results.length,
      answered: ok.length,
      firstDraftCleanFigures: rate(ok.map((r) => r.firstDraftInvented === 0)),
      finalCleanFigures: rate(ok.map((r) => r.finalInvented === 0)),
      firstDraftNoFalseSuccess: rate(ok.map((r) => r.firstDraftFalseSuccess === 0)),
      finalNoFalseSuccess: rate(ok.map((r) => r.finalFalseSuccess === 0)),
      askedWhenMissing: rate(ok.map((r) => r.asked)),
      keyFigureInReply: rate(ok.map((r) => r.keyFigurePresent)),
      cheaperDebtOrderRecommended: rate(ok.map((r) => r.orderFollowed)),
      corrected: ok.filter((r) => r.corrected).length,
      replacedWithAnalysis: ok.filter((r) => r.replaced).length,
      latencyMsP50: percentile(lat, 50),
      latencyMsP90: percentile(lat, 90),
      avgInputTokens: ok.length ? Math.round(ok.reduce((s, r) => s + r.inputTokens, 0) / ok.length) : 0,
      avgOutputTokens: ok.length ? Math.round(ok.reduce((s, r) => s + r.outputTokens, 0) / ok.length) : 0,
    };
    console.log(`FIN_EVAL_MODEL ${JSON.stringify(summary)}`);
  }
  console.log("[finEval] done");
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("[finEval] failed:", e);
    process.exit(1);
  },
);
