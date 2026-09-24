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

const ATTRIBUTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "@author tag", re: /@author\b/i },
  { label: "Author: comment line", re: /^\s*(?:\/\/|\*|#)\s*Author\s*:/m },
  { label: "Authored by", re: /\bauthored by\b/i },
  { label: "Co-authored-by", re: /\bco-authored-by\b/i },
  { label: "Signed-off-by", re: /\bsigned-off-by\b/i },
  {
    label: "AI tool credited as author",
    re: /\b(?:written|generated|created|authored|produced|implemented|refactored|fixed)\s+(?:by|with|using)\s+(?:claude|chatgpt|gpt-?\d|copilot|cursor|codex|gemini|an? (?:ai|llm)|kiro)\b/i,
  },
  { label: "TODO/FIXME with an owner", re: /\b(?:TODO|FIXME|HACK|XXX)\s*\(\s*[A-Za-z][\w.-]*\s*\)/ },
];

const SELF = join(import.meta.dirname, "no-authorship-attribution.test.ts");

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
