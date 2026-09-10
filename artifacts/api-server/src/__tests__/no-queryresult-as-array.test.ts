/**
 * A `QueryResult` must never be treated as an array again — enforced across the whole repository.
 *
 * ## What this class of bug did
 *
 * `db.execute()` on `drizzle-orm/node-postgres` resolves to a pg `QueryResult` — `{ rows, rowCount,
 * fields }` — not an array. Twenty call sites wrote the natural-looking thing:
 *
 *     const [countRow] = await db.execute(sql`SELECT COUNT(*) …`) as unknown as any[];
 *     const rows       = await db.execute(sql`SELECT …`) as unknown as any[];  // rows.map(…)
 *
 * Both throw on the FIRST request, every request:
 *
 *     TypeError: (intermediate value) is not iterable
 *     TypeError: rows.map is not a function
 *
 * Twenty admin endpoints were dead on arrival, one of them the fraud review queue. The reason it
 * passed review is the reason this test exists: `as unknown as any[]` does not describe the value,
 * it silences the compiler's objection TO the value. The double cast is *required* because a single
 * `as any[]` is rejected — so the type system said "that is not an array" and was overruled twenty
 * times in a row.
 *
 * ## Why a source sweep rather than a type rule
 *
 * The compiler cannot help: the whole point of the cast is to defeat it. `executeRows` exists so
 * nothing needs to know the driver's shape, but nothing stops the next author reaching for the cast
 * again. This is the check that notices.
 *
 * The sweep covers every workspace, not the twenty endpoints that were fixed — a repeat in the
 * mobile app or a lib would be just as dead.
 */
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

/** Every .ts/.tsx file under the roots, skipping build output and dependencies. */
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

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const FILES = sourceFiles();

/**
 * `db.ts` and `dbRows.ts` quote the offending pattern in their docblocks to explain the incident.
 * `codeOnly` strips comments, so they need no exemption — but a file that used the cast in real
 * code would still be caught. Listed so a reader knows the quoting is deliberate, and checked
 * below so that turning a comment back into code does not go unnoticed.
 */
const QUOTES_THE_PATTERN_IN_COMMENTS = [
  "artifacts/api-server/src/db.ts",
  "artifacts/api-server/src/dbRows.ts",
];

/**
 * The one file allowed to use the cast in real code.
 *
 * `execute-returns-a-queryresult.test.ts` REPRODUCES the failure deliberately — it builds a pg
 * `QueryResult` and casts it, so that the two TypeErrors are demonstrated rather than described.
 * Exempting it is not a loophole: it is the test that proves the bug is real, and if it stopped
 * casting it would stop testing anything.
 *
 * The exemption is a single named path rather than a glob over `__tests__`, so a new test cannot
 * quietly inherit it.
 */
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

/*
 * ── THE PATTERNS ARE ASSEMBLED, NEVER WRITTEN OUT ──────────────────────────────
 *
 * A first version of this file spelled the offending cast literally in its regexes and in its
 * failure messages — and then flagged ITSELF, because `codeOnly` strips comments but not string
 * literals. That is a genuinely useful thing to have learned rather than worked around: a sweep
 * that cannot survive its own rule will be silenced by whoever hits it next, and a silenced sweep
 * is worse than none.
 *
 * So the needle is built from fragments. The file never contains the sequence it forbids, in code
 * OR in a string, and needs no exemption for itself.
 */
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
    /*
     * ── SCOPED TO `execute()`, DELIBERATELY ────────────────────────────────────
     *
     * A first version flagged EVERY `as unknown as T[]` in the repository and caught three
     * innocent lines:
     *
     *     inArray(transactions.type, BILL_TYPES as unknown as string[])
     *
     * That widens a `readonly` tuple for drizzle's `inArray`. It is not a database result and
     * cannot produce the failure this file exists to prevent. Leaving it flagged would have made
     * the sweep cry wolf on `psb-bills.ts`, `flutterwave-bills.ts` and `vtpass-bills.ts` — and a
     * check that reports innocent code is a check somebody deletes.
     *
     * So the array-typed variant is only an offence when the thing being cast is an
     * `execute()` result. The unscoped `any[]` double cast above stays unscoped, because that
     * exact spelling has no legitimate use here.
     */
    const scoped = new RegExp("await\\s+(db|tx)\\s*\\.\\s*execute\\s*\\([^;]*\\)[^;]*" + AS_UNKNOWN + "(Array\\s*<|[A-Za-z_$][\\w$]*\\s*\\[\\s*\\])");
    const offenders = FILES.filter((f) => scoped.test(codeOnly(fs.readFileSync(f, "utf8"))))
      .map((f) => path.relative(REPO, f));
    expect(offenders, `these files double-cast an execute() result to an array type:\n  ${offenders.join("\n  ")}`).toEqual([]);
  });

  it("never destructures the result of db.execute / tx.execute as an array", () => {
    /*
     * `const [row] = await db.execute(…)` is the shape that throws
     * "(intermediate value) is not iterable". It needs no cast to be written, so the two checks
     * above would miss it.
     */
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
    /*
     * `(await db.execute(…)).map(…)` and `.length` on the result itself. Same failure, different
     * spelling — "rows.map is not a function".
     */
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
    /*
     * Guards the guard: if someone edits `db.ts`'s explanatory comment into real code, the checks
     * above still catch it — but this makes the intent explicit rather than relying on a reader
     * noticing that `codeOnly` runs first.
     */
    for (const rel of QUOTES_THE_PATTERN_IN_COMMENTS) {
      const full = path.join(REPO, rel);
      if (!fs.existsSync(full)) continue;
      const stripped = codeOnly(fs.readFileSync(full, "utf8"));
      // The raw file may mention it in prose; the stripped file must not.
      expect(ANY_ARRAY.test(stripped), `${rel} uses the cast in code, not just in a comment`).toBe(false);
    }
  });
});
