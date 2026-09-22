/**
 * No comment, doc or test in this repository claims an author.
 *
 * ## Why this is a test and not a one-off sweep
 *
 * The owner asked for tool and author names to be removed from comments and docs. A search found
 * none to remove — the codebase is unusually heavily commented and none of it is signed. So the work
 * is not a deletion, it is keeping it that way, and a sweep that is not enforced regresses the first
 * time somebody pastes in a template with an `@author` line.
 *
 * The tool names in `ATTRIBUTION_PATTERNS` below are a DENYLIST, not a mention: each entry is a
 * prohibition that costs nothing to keep and catches a reintroduction. Do not "clean up" the list by
 * deleting the names from it — that removes the guard, not the trace. Same reasoning as the retired
 * vendor kept on the denylist in `no-vendor-names-in-ui.test.ts`.
 *
 * ## Why authorship in comments is worth forbidding
 *
 * The comments in this codebase are unusually load bearing — most modules open by naming the
 * incident that motivated them, and that commentary is effectively the architecture record. A name
 * attached to one of those changes what it is. "Fixed by X" invites the reader to evaluate the
 * author instead of the reasoning, dates the comment in a way the reasoning is not dated, and makes
 * the record read as a changelog rather than as an explanation that is still true.
 *
 * It also matters for the specific thing the owner asked about: several files were written with
 * agent assistance, and a tool name in a comment is a fact about how a line was produced, not about
 * what it does. The next person reading `providerHealth.ts` needs to know why a timeout opens the
 * breaker immediately. Who typed it is not part of that.
 *
 * `git` already records authorship, precisely, per line, without any of these costs.
 *
 * ## Scope
 *
 * Every `.ts`/`.tsx` under the three app sources and `lib/`, plus the Markdown in `docs/` and the
 * repository root. Deliberately includes tests: a signed test comment is the same problem.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..", "..", "..", "..");

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".expo",
  ".bundle-check",
  "build",
  "coverage",
  /*
   * Agent working records, not product source. They are task descriptions and review notes rather
   * than comments or documentation, and rewriting them would be editing a history of decisions
   * rather than removing a name from an explanation.
   */
  ".agents",
]);

function walk(dir: string, match: RegExp, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      if (SKIP_DIRS.has(entry.name)) continue;
    }
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, match, out);
    else if (match.test(entry.name)) out.push(full);
  }
  return out;
}

const SOURCE_FILES = [
  ...walk(join(REPO, "artifacts", "api-server", "src"), /\.tsx?$/),
  ...walk(join(REPO, "artifacts", "pulsepay-web", "src"), /\.tsx?$/),
  ...walk(join(REPO, "artifacts", "pulsepay-mobile"), /\.tsx?$/),
  ...walk(join(REPO, "lib"), /\.tsx?$/),
];

const DOC_FILES = [
  ...walk(join(REPO, "docs"), /\.md$/),
  ...readdirSync(REPO)
    .filter((f) => f.endsWith(".md"))
    .map((f) => join(REPO, f))
    .filter((f) => statSync(f).isFile()),
];

/**
 * Attribution patterns, written to catch the forms that actually appear.
 *
 * Each is anchored so it cannot fire on ordinary prose. `written by` alone is useless — this
 * codebase says "a row written by the old route" and "written by exactly one screen" all over the
 * place — so the person-shaped forms require a capitalised name or a first-person claim.
 */
const ATTRIBUTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "@author tag", re: /@author\b/i },
  /*
   * A COMMENT-ONLY, case-sensitive `Author:`. The comment marker is required and `Author` must be
   * capitalised, because `author` is a legitimate field name in this product and a first pass
   * without those two constraints flagged three real uses:
   *
   *   statements.ts     `Author: ISSUER.fullName` — PDF metadata. The bank authored the statement.
   *   support/routes.ts `author: m.authorType`    — who wrote a support message.
   *   supportLogic.ts   `author:`                 — the same field on the mobile side.
   *
   * A detector that flags the domain model is a detector somebody switches off.
   */
  { label: "Author: comment line", re: /^\s*(?:\/\/|\*|#)\s*Author\s*:/m },
  { label: "Authored by", re: /\bauthored by\b/i },
  { label: "Co-authored-by", re: /\bco-authored-by\b/i },
  { label: "Signed-off-by", re: /\bsigned-off-by\b/i },
  /*
   * An AI tool credited as the writer. Bare product names are NOT matched: `recurringCharge.ts`
   * lists "openai" and "anthropic" as merchant names for subscription detection, and
   * `ai/config/AIConfig.ts` holds Bedrock model ids that contain "claude". Those are data.
   */
  {
    label: "AI tool credited as author",
    re: /\b(?:written|generated|created|authored|produced|implemented|refactored|fixed)\s+(?:by|with|using)\s+(?:claude|chatgpt|gpt-?\d|copilot|cursor|codex|gemini|an? (?:ai|llm)|kiro)\b/i,
  },
  /*
   * There is deliberately NO "AI-assisted" pattern.
   *
   * It was written, and it flagged `SupportCenter.tsx`'s "AI assisted" badge — the label customers
   * and agents see on a reply the assistant drafted. That is a product feature being named
   * accurately, and it is the opposite of an authorship credit hidden in a comment: it is a
   * disclosure the reader is entitled to. Forbidding the phrase would have made the product harder
   * to describe in order to satisfy a rule about comments.
   */
  /*
   * `TODO(name)` / `FIXME(name)`. Assigns work to a person who may not be here, which is the same
   * problem in the future tense — and an unowned TODO is more honest than one addressed to somebody
   * who left.
   */
  { label: "TODO/FIXME with an owner", re: /\b(?:TODO|FIXME|HACK|XXX)\s*\(\s*[A-Za-z][\w.-]*\s*\)/ },
];

/**
 * This file, which necessarily contains every pattern it forbids.
 *
 * Excluded by path rather than by some marker comment, so the exemption cannot be copied into
 * another file by pasting a line.
 */
const SELF = join(import.meta.dirname, "no-authorship-attribution.test.ts");

/** Report every offending file at once — one failure per run is a slow way to clean up. */
function offenders(files: string[]): string[] {
  const found: string[] = [];
  for (const file of files) {
    if (file === SELF) continue;
    const text = readFileSync(file, "utf8");
    for (const { label, re } of ATTRIBUTION_PATTERNS) {
      const match = text.match(re);
      if (match) {
        found.push(`${file.replace(REPO, "")} — ${label}: "${match[0].trim().slice(0, 60)}"`);
      }
    }
  }
  return found;
}

describe("nothing in the codebase is signed", () => {
  it("scans a meaningful number of files, so a passing run means something", () => {
    // Vacuity guard. A broken walk would otherwise report a clean repository.
    expect(SOURCE_FILES.length).toBeGreaterThan(500);
    expect(DOC_FILES.length).toBeGreaterThan(10);
  });

  it("has no authorship attribution in any source file", () => {
    expect(offenders(SOURCE_FILES)).toEqual([]);
  });

  it("has no authorship attribution in any document", () => {
    expect(offenders(DOC_FILES)).toEqual([]);
  });

  it("still recognises the patterns it is looking for", () => {
    /*
     * The assertions above pass on an empty result set, so they would also pass if every regex were
     * broken. These prove the detector works — and the negative cases prove it does not fire on the
     * ordinary prose this codebase is full of.
     */
    const shouldMatch = [
      "/** @author Ada Obi */",
      " * Author: Ada Obi",
      "// Co-authored-by: someone",
      "// this was written by Claude",
      "/* generated with ChatGPT */",
      "// TODO(ada): fix this",
    ];
    for (const sample of shouldMatch) {
      expect(
        ATTRIBUTION_PATTERNS.some((p) => p.re.test(sample)),
        `should have flagged: ${sample}`,
      ).toBe(true);
    }

    const shouldNotMatch = [
      "// a row written by the old route holds a plaintext value",
      "// `device_model` is written by every path that creates a session row",
      '  "openai",',
      'general: "us.anthropic.claude-haiku-4-5-20251001-v1:0",',
      "// TODO: rename this once the provider confirms",
      "// the agent queue would then hold two cases for one customer",
      "// Reduce a stored provider_status to the only question these checks ask of it",
      // The three real uses that a looser `Author:` pattern flagged. All legitimate.
      "      Author: ISSUER.fullName,",
      "        author: m.authorType,",
      '<PulseAssistMark size={12} /> AI assisted',
    ];
    for (const sample of shouldNotMatch) {
      expect(
        ATTRIBUTION_PATTERNS.some((p) => p.re.test(sample)),
        `should NOT have flagged: ${sample}`,
      ).toBe(false);
    }
  });
});
