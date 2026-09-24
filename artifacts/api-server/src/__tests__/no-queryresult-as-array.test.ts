import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(__dirname, "../../../..");
const ROOTS = [
  "artifacts/api-server/src",
  "artifacts/pulsepay-web/src",
  "artifacts/pulsepay-mobile",
  "lib",
];

function sourceFiles(): string[] {
  const out: string[] = [];
  const skip = new Set(["node_modules", "dist", "build", ".expo", "coverage", "dist-exec", "dist-verify"]);
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name)) walk(full);
      } else if (/\.tsx?$/.test(e.name)) {
        out.push(full);
      }
    }
  };
  for (const r of ROOTS) walk(path.join(REPO, r));
  return out;
}

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const FILES = sourceFiles();

const QUOTES_THE_PATTERN_IN_COMMENTS = [
  "artifacts/api-server/src/db.ts",
  "artifacts/api-server/src/dbRows.ts",
];

const REPRODUCES_THE_BUG_ON_PURPOSE = [
  "artifacts/api-server/src/__tests__/execute-returns-a-queryresult.test.ts",
];

describe("the sweep itself", () => {
  it("found a realistic number of source files, so it cannot pass vacuously", () => {
    expect(FILES.length).toBeGreaterThan(400);
  });

  it("covers all four workspaces", () => {
    for (const root of ROOTS) {
      expect(FILES.some((f) => f.includes(root.replace(/\//g, path.sep)))).toBe(true);
    }
  });
});

const AS_UNKNOWN = ["as", "\\s+unknown\\s+", "as", "\\s+"].join("");
const ANY_ARRAY = new RegExp(AS_UNKNOWN + "any\\s*\\[\\s*\\]");
const ANY_ARRAY_LIKE = new RegExp(AS_UNKNOWN + "(Array\\s*<|[A-Za-z_$][\\w$]*\\s*\\[\\s*\\])");

describe("no database result is cast to an array", () => {
  it("has no double-cast-to-any-array anywhere in real code", () => {
    const offenders = FILES.filter((f) => ANY_ARRAY.test(codeOnly(fs.readFileSync(f, "utf8"))))
      .map((f) => path.relative(REPO, f))
      .filter((rel) => !REPRODUCES_THE_BUG_ON_PURPOSE.includes(rel));
    expect(offenders, `these files defeat the type system to treat a value as an array — use executeRows:\n  ${offenders.join("\n  ")}`).toEqual([]);
  });

  it("has no array-typed variant of the cast applied to an execute() result", () => {
    const scoped = new RegExp("await\\s+(db|tx)\\s*\\.\\s*execute\\s*\\([^;]*\\)[^;]*" + AS_UNKNOWN + "(Array\\s*<|[A-Za-z_$][\\w$]*\\s*\\[\\s*\\])");
    const offenders = FILES.filter((f) => scoped.test(codeOnly(fs.readFileSync(f, "utf8"))))
      .map((f) => path.relative(REPO, f));
    expect(offenders, `these files double-cast an execute() result to an array type:\n  ${offenders.join("\n  ")}`).toEqual([]);
  });

  it("never destructures the result of db.execute / tx.execute as an array", () => {
    const offenders: string[] = [];
    for (const f of FILES) {
      const code = codeOnly(fs.readFileSync(f, "utf8"));
      if (/const\s*\[[^\]]*\]\s*=\s*await\s+(db|tx)\s*\.\s*execute\s*\(/.test(code)) {
        offenders.push(path.relative(REPO, f));
      }
    }
    expect(offenders, `these files array-destructure a QueryResult:\n  ${offenders.join("\n  ")}`).toEqual([]);
  });

  it("never calls an array method directly on the result of execute", () => {
    const offenders: string[] = [];
    for (const f of FILES) {
      const code = codeOnly(fs.readFileSync(f, "utf8"));
      if (/await\s+(db|tx)\s*\.\s*execute\s*\([^;]*\)\s*\)?\s*\.\s*(map|filter|forEach|reduce|some|every|length|slice)\b/.test(code)) {
        offenders.push(path.relative(REPO, f));
      }
    }
    expect(offenders, `these files use an array method on a QueryResult:\n  ${offenders.join("\n  ")}`).toEqual([]);
  });
});

describe("the safe helper exists and is the documented route", () => {
  it("executeRows is exported from db.ts", () => {
    const dbSrc = fs.readFileSync(path.join(REPO, "artifacts/api-server/src/db.ts"), "utf8");
    expect(dbSrc).toMatch(/export async function executeRows/);
  });

  it("rowsOf is testable without a database, which is why it lives apart from the pool", () => {
    const rowsSrc = fs.readFileSync(path.join(REPO, "artifacts/api-server/src/dbRows.ts"), "utf8");
    expect(rowsSrc).toMatch(/export function rowsOf/);
    expect(rowsSrc).not.toMatch(/new Pool\(/);
  });

  it("the files that quote the pattern do so only in comments", () => {
    for (const rel of QUOTES_THE_PATTERN_IN_COMMENTS) {
      const full = path.join(REPO, rel);
      if (!fs.existsSync(full)) continue;
      const stripped = codeOnly(fs.readFileSync(full, "utf8"));
      expect(ANY_ARRAY.test(stripped), `${rel} uses the cast in code, not just in a comment`).toBe(false);
    }
  });
});
