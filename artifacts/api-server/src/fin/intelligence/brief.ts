/*
 * Turning a PlanningBrief into (a) the section of Fin's prompt that carries the analysis, (b) a
 * plain reply Fin can fall back on when the model's draft fails the figure check, and (c) the short
 * "How I worked this out" note under a plan.
 */

import type { PlanningBrief } from "./planner.js";

const SOURCE_LABEL = {
  records: "from their PulsePay records",
  customer: "they set this up or told Fin earlier",
  derived: "worked out from their records",
  message: "from the message they just sent",
} as const;

function formatDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function renderBriefForPrompt(brief: PlanningBrief): string {
  if (!brief.intents.length && !brief.knowledge.length) return "";
  const out: string[] = ["## FINANCIAL ANALYSIS FOR THIS QUESTION"];
  out.push(
    "PulsePay's calculators prepared this for the message just sent, from the records above and what the customer wrote. " +
      "The arithmetic is done. Your job is to explain it clearly and recommend, not to recalculate.",
  );

  if (brief.facts.length) {
    out.push("### What is known");
    for (const f of brief.facts) out.push(`- ${f.text} [${SOURCE_LABEL[f.source]}]`);
  }
  if (brief.calculations.length) {
    out.push("### Calculated (exact; quote these figures, do not recompute or adjust them)");
    for (const c of brief.calculations) {
      out.push(`- ${c.title}:`);
      for (const l of c.lines) out.push(`  - ${l}`);
    }
  }
  if (brief.recommendationBasis.length) {
    out.push("### What the comparison shows");
    for (const r of brief.recommendationBasis) out.push(`- ${r}`);
  }
  if (brief.alternatives.length) {
    out.push("### Alternatives to mention");
    for (const a of brief.alternatives) out.push(`- ${a}`);
  }
  if (brief.assumptions.length) {
    out.push("### Assumptions (tell the customer which of these you relied on)");
    for (const a of brief.assumptions) out.push(`- ${a}`);
  }
  if (brief.questions.length) {
    out.push(brief.blocking
      ? "### MISSING — ASK BEFORE RECOMMENDING\nThe plan cannot be worked out without these. Say briefly what you can already see, then ask. Do not give a plan, a target or an amount to save until they answer."
      : "### Worth asking (the plan works without these, but would be better with them)");
    for (const q of brief.questions) out.push(`- ${q}`);
  }
  if (brief.knowledge.length) {
    out.push("### Verified knowledge (use this rather than what you remember; name the source when you rely on a rule or official figure)");
    for (const k of brief.knowledge) {
      const e = k.entry;
      const label = e.kind === "guideline" ? "guideline, not a rule" : e.kind === "regulation" ? "regulation" : e.kind === "official_figure" ? "official figure" : "background";
      out.push(`- ${e.title} (${label}; source: ${e.sources.map((s) => s.name).join("; ")}; checked ${formatDate(e.verifiedAt)}${k.stale ? "; PAST ITS REVIEW DATE, say it may be out of date" : ""}${e.volatile ? "; changes often, do not quote a current figure" : ""}):`);
      for (const f of e.facts) out.push(`  - ${f}`);
    }
  }
  out.push(
    "### How to answer",
    "- Every naira figure you write must appear in this analysis or in the records above. Do not add, multiply, average or estimate a new figure. You may round a figure to \"about\" the nearest thousand.",
    "- Make clear which numbers come from their records, which you calculated (say \"works out to\" or \"would be\"), and which rest on an assumption (say \"assuming\").",
    "- Before recommending, consider the whole picture above: income, commitments, savings, debts and goals. Give one recommendation, say why, and mention the main alternative.",
    "- Never say you created, changed or saved anything unless it is in WHAT YOU HAVE ALREADY DONE.",
    "- For investments, explain the options and risks. You are not a licensed investment adviser and must not name a specific product to buy.",
    "- A short note on how you worked it out is added under your reply automatically, so do not write your own sources list.",
  );
  return out.join("\n");
}

/** A plain, figure-safe reply built only from the brief. Used when the model's draft fails the check. */
export function renderBriefReply(brief: PlanningBrief): string {
  const parts: string[] = [];
  if (brief.blocking) {
    const known = brief.facts.slice(0, 2).map((f) => f.text);
    if (known.length) parts.push(`Here is what I can see: ${known.join("; ")}.`);
    parts.push(`To work this out properly I need to know: ${brief.questions.join(" ")}`);
    return parts.join("\n\n");
  }
  for (const c of brief.calculations.slice(0, 3)) {
    parts.push(`**${c.title}**\n${c.lines.join(" ")}`);
  }
  if (brief.recommendationBasis.length) parts.push(brief.recommendationBasis.join(" "));
  if (!brief.calculations.length && brief.knowledge.length) {
    for (const k of brief.knowledge.slice(0, 2)) parts.push(`**${k.entry.title}**\n${k.entry.facts.slice(0, 3).join(" ")}`);
  }
  if (brief.questions.length) parts.push(`It would help to know: ${brief.questions.join(" ")}`);
  return parts.join("\n\n");
}

/** "How I worked this out", in at most five short lines. Empty when there is nothing to attribute. */
export function provenanceNote(brief: PlanningBrief): string {
  if (!brief.calculations.length && !brief.knowledge.length) return "";
  const lines: string[] = [];
  const from = (source: string) => brief.facts.filter((f) => f.source === source).length;
  const recordFacts = from("records") + from("derived");
  if (recordFacts) lines.push("Your figures come from your PulsePay records" + (from("derived") ? " (averages are over your complete months)" : "") + ".");
  if (from("customer") || from("message")) lines.push("Some figures are what you told me; I have not verified them.");
  if (brief.calculations.length) lines.push(`Calculated by PulsePay: ${brief.calculations.map((c) => c.title.replace(/^.*?: /, "").toLowerCase()).slice(0, 3).join(", ")}.`);
  if (brief.assumptions.length) lines.push(`Assumed: ${brief.assumptions[0]}${brief.assumptions.length > 1 ? ` (and ${brief.assumptions.length - 1} more)` : ""}`);
  if (brief.knowledge.length) {
    const srcs = brief.knowledge
      .filter((k) => k.entry.kind !== "guideline" || k.entry.sources.some((s) => !/internal/.test(s.name)))
      .map((k) => `${k.entry.sources[0]!.name.replace(/[,:].*$/, "")} (checked ${formatDate(k.entry.verifiedAt)}${k.stale ? ", may be out of date" : ""})`);
    if (srcs.length) lines.push(`Sources: ${[...new Set(srcs)].slice(0, 3).join("; ")}.`);
  }
  return lines.length ? `\n\n**How I worked this out**\n${lines.slice(0, 5).map((l) => `- ${l}`).join("\n")}` : "";
}
