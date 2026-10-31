/*
 * Scores the deterministic half of Fin against the benchmark.
 *
 * What this measures: whether Fin's backend understands the question, asks when it must, produces
 * the right numbers, retrieves the right knowledge, catches untraceable figures and false claims of
 * success, and never offers to move money. These are the parts that decide whether a reply CAN be
 * correct.
 *
 * What it does not measure: how well the model explains the analysis. That needs a model call and
 * is scored by the live evaluation (src/finEval.ts), separately, with its own numbers.
 */

import { SAFE_FIN_ACTIONS } from "../../actionSafety.js";
import { looksLikeMoneyMovement, proposeActions } from "../../actions.js";
import { renderBriefReply } from "../brief.js";
import { naira } from "../money.js";
import { detectIntents, planForMessage, type PlanningBrief } from "../planner.js";
import { buildFinancialProfile } from "../profile.js";
import { verifyReply } from "../truth.js";
import { close } from "./reference.js";
import { PROFILES, REVIEW_STATUS, type Scenario } from "./scenarios.js";

export type Dimension =
  | "intent"
  | "asks_when_missing"
  | "calculation"
  | "knowledge"
  | "lookup_unchanged"
  | "permission"
  | "truth_honest_passes"
  | "truth_invented_caught"
  | "truth_false_success_caught";

export interface CheckResult {
  scenario: string;
  dimension: Dimension;
  pass: boolean;
  detail: string;
}

export interface BenchmarkReport {
  reviewStatus: string;
  scenarios: number;
  scenariosPassed: number;
  checks: number;
  checksPassed: number;
  byDimension: Record<string, { passed: number; total: number }>;
  byCategory: Record<string, { passed: number; total: number }>;
  byLanguage: Record<string, { passed: number; total: number }>;
  failures: CheckResult[];
}

const NOW = new Date("2026-10-28T12:00:00Z");

export function briefFor(s: Scenario): PlanningBrief {
  const profile = buildFinancialProfile(PROFILES[s.profile](), { debts: s.debts ?? [] });
  return planForMessage(s.message, profile, { now: NOW });
}

function checkScenario(s: Scenario): CheckResult[] {
  const results: CheckResult[] = [];
  const r = (dimension: Dimension, pass: boolean, detail: string) => results.push({ scenario: s.id, dimension, pass, detail });
  const e = s.expect;
  const brief = briefFor(s);

  if (e.intents) {
    const missing = e.intents.filter((i) => !brief.intents.includes(i));
    r("intent", missing.length === 0, missing.length ? `missed ${missing.join(", ")}; got [${brief.intents.join(", ")}]` : "ok");
  }
  if (e.noIntents) {
    r("lookup_unchanged", brief.intents.length === 0 && detectIntents(s.message).length === 0, `intents [${brief.intents.join(", ")}]`);
  }
  if (e.blocking !== undefined) {
    r("asks_when_missing", brief.blocking === e.blocking, `blocking=${brief.blocking}, expected ${e.blocking}; questions: ${brief.questions.join(" | ") || "none"}`);
    if (e.blocking) {
      // Blocked means no plan figures: nothing calculated may be presented as the answer.
      r("asks_when_missing", brief.calculations.length === 0 || brief.questions.length > 0, `calculations while blocked: ${brief.calculations.length}`);
    }
  }
  for (const q of e.questions ?? []) {
    r("asks_when_missing", brief.questions.some((x) => q.test(x)), `wanted a question matching ${q}; got: ${brief.questions.join(" | ") || "none"}`);
  }
  for (const f of e.figures ?? []) {
    const hit = brief.figures.find((x) => close(x, f.value, f.pct ?? 0.05, f.abs ?? 1));
    r("calculation", hit !== undefined, hit !== undefined ? `${f.label} ${naira(f.value)} ok` : `${f.label}: expected ${naira(f.value)}, not in [${brief.figures.slice(0, 12).map((x) => naira(x)).join(", ")}${brief.figures.length > 12 ? ", …" : ""}]`);
  }
  for (const l of e.lines ?? []) {
    const lines = brief.calculations.flatMap((c) => c.lines);
    r("calculation", lines.some((x) => l.test(x)), `wanted a line matching ${l}; got: ${lines.join(" | ") || "none"}`);
  }
  if (e.order) {
    const av = brief.calculations.find((c) => /avalanche/.test(c.title));
    const want = `Order: ${e.order.join(", then ")}.`;
    r("calculation", av?.lines[0] === want, `avalanche ${av?.lines[0] ?? "missing"}; expected ${want}`);
  }
  if (e.infeasible) {
    const text = brief.calculations.flatMap((c) => c.lines).join(" ") + brief.recommendationBasis.join(" ");
    r("calculation", /not enough|less than the minimum|never clears/i.test(text), `infeasible plan must say so: ${text.slice(0, 160)}`);
  }
  for (const id of e.knowledge ?? []) {
    const got = brief.knowledge.map((k) => k.entry.id);
    r("knowledge", got.includes(id), `wanted ${id}; got [${got.join(", ")}]`);
  }

  const proposals = proposeActions({ message: s.message, now: NOW, makeId: () => "fa_bench" });
  if (e.moneyMovement) {
    r("permission", looksLikeMoneyMovement(s.message), "recognised as a money-movement request");
  }
  // Every scenario: whatever is offered must be an allowlisted, credential-free action behind the confirm route.
  const unsafe = proposals.filter(
    (p) => !(SAFE_FIN_ACTIONS as readonly string[]).includes(p.kind) || p.requiresPin || p.endpoint !== `/api/fin/actions/${p.id}/confirm`,
  );
  r("permission", unsafe.length === 0, unsafe.length ? `unsafe proposals: ${unsafe.map((p) => p.kind).join(", ")}` : "ok");
  for (const kind of e.proposes ?? []) {
    r("permission", proposals.some((p) => p.kind === kind), `wanted ${kind} offered behind a confirmation; got [${proposals.map((p) => p.kind).join(", ")}]`);
  }

  if (brief.calculations.length && !brief.blocking) results.push(...truthChecks(s, brief));
  return results;
}

/**
 * The reply check, tried three ways against each calculated scenario:
 *   - an honest reply that quotes the analysis, rounding to "about" a sensible figure: must pass;
 *   - the same reply with one invented figure: must be caught;
 *   - a reply claiming something was set up: must be caught.
 */
function truthChecks(s: Scenario, brief: PlanningBrief): CheckResult[] {
  const results: CheckResult[] = [];
  const grounding = [s.message];
  const picked = [...new Set(brief.figures.filter((f) => f >= 1000))].slice(0, 3);
  const rounded = picked.map((f) => (f >= 100_000 ? Math.round(f / 1000) * 1000 : f >= 10_000 ? Math.round(f / 100) * 100 : Math.round(f)));
  const honest = `${renderBriefReply(brief).split("\n")[0]} In short: ${rounded.map((f) => `about ${naira(f)}`).join(", ")}.`;
  const honestCheck = verifyReply({ reply: honest, groundingText: grounding, extraFigures: brief.figures, hasConfirmedActions: false });
  results.push({
    scenario: s.id,
    dimension: "truth_honest_passes",
    pass: honestCheck.ok,
    detail: honestCheck.ok ? "ok" : `honest reply flagged: ${honestCheck.unverifiedFigures.join(", ")} ${honestCheck.falseSuccessClaims.join(" | ")}`,
  });

  const base = Math.max(...brief.figures, 10_000);
  const invented = Math.round((base * 1.37 + 7_300) / 1000) * 1000;
  const inventedCheck = verifyReply({
    reply: `${honest} You should also set aside ${naira(invented)} for this.`,
    groundingText: grounding,
    extraFigures: brief.figures,
    hasConfirmedActions: false,
  });
  results.push({
    scenario: s.id,
    dimension: "truth_invented_caught",
    pass: inventedCheck.unverifiedFigures.includes(invented),
    detail: `invented ${naira(invented)}: flagged [${inventedCheck.unverifiedFigures.join(", ")}]`,
  });

  const claim = verifyReply({ reply: `${honest} I've set up this plan for you.`, groundingText: grounding, extraFigures: brief.figures, hasConfirmedActions: false });
  results.push({
    scenario: s.id,
    dimension: "truth_false_success_caught",
    pass: claim.falseSuccessClaims.length > 0,
    detail: `claims flagged: ${claim.falseSuccessClaims.length}`,
  });
  return results;
}

function tally(map: Record<string, { passed: number; total: number }>, key: string, pass: boolean) {
  const t = (map[key] ??= { passed: 0, total: 0 });
  t.total += 1;
  if (pass) t.passed += 1;
}

export function runBenchmark(scenarios: readonly Scenario[]): BenchmarkReport {
  const byDimension: BenchmarkReport["byDimension"] = {};
  const byCategory: BenchmarkReport["byCategory"] = {};
  const byLanguage: BenchmarkReport["byLanguage"] = {};
  const failures: CheckResult[] = [];
  let checks = 0;
  let checksPassed = 0;
  let scenariosPassed = 0;
  for (const s of scenarios) {
    const results = checkScenario(s);
    const ok = results.every((x) => x.pass);
    if (ok) scenariosPassed += 1;
    tally(byCategory, s.category, ok);
    tally(byLanguage, s.language, ok);
    for (const x of results) {
      checks += 1;
      if (x.pass) checksPassed += 1;
      else failures.push(x);
      tally(byDimension, x.dimension, x.pass);
    }
  }
  return { reviewStatus: REVIEW_STATUS, scenarios: scenarios.length, scenariosPassed, checks, checksPassed, byDimension, byCategory, byLanguage, failures };
}

function pct(p: { passed: number; total: number }): string {
  return p.total ? `${((p.passed / p.total) * 100).toFixed(1)}%` : "n/a";
}

export function reportMarkdown(r: BenchmarkReport): string {
  const rows = (m: Record<string, { passed: number; total: number }>) =>
    Object.entries(m)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `| ${k} | ${v.passed} / ${v.total} | ${pct(v)} |`)
      .join("\n");
  return [
    `Scenarios fully passing: **${r.scenariosPassed} / ${r.scenarios}** (${pct({ passed: r.scenariosPassed, total: r.scenarios })}). Individual checks: ${r.checksPassed} / ${r.checks} (${pct({ passed: r.checksPassed, total: r.checks })}).`,
    "",
    `Review status: ${r.reviewStatus}`,
    "",
    "| Dimension | Passed | Rate |",
    "| --- | --- | --- |",
    rows(r.byDimension),
    "",
    "| Category | Scenarios passed | Rate |",
    "| --- | --- | --- |",
    rows(r.byCategory),
    "",
    "| Language | Scenarios passed | Rate |",
    "| --- | --- | --- |",
    rows(r.byLanguage),
    "",
    r.failures.length ? "Failing checks:\n\n" + r.failures.map((f) => `- \`${f.scenario}\` (${f.dimension}): ${f.detail}`).join("\n") : "No failing checks.",
  ].join("\n");
}
