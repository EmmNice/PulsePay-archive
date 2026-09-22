/**
 * `db.execute()` returns a pg QueryResult, not an array — and twenty endpoints were
 * written as if it were.
 *
 * ## How this was found
 *
 * A production log line, firing repeatedly:
 *
 *     unhandled failure: TypeError: (intermediate value) is not iterable
 *         at routes.ts:26884
 *
 * The line reported is inside the admin fraud-alerts query, and an earlier investigation
 * recorded the cause as `sql.join(filters, …)` "when `filters` is not iterable".
 * `filters` is a local `any[]` built by two `push` calls — it cannot be non-iterable,
 * and that diagnosis would have produced a fix that changed nothing.
 *
 * The real cause is twenty lines of this shape:
 *
 *     const [countRow] = await db.execute(sql`SELECT COUNT(*) …`) as unknown as any[];
 *     const rows       = await db.execute(sql`SELECT …`) as unknown as any[];
 *     …
 *     rows.map(…)
 *
 * PRODUCTION VERIFIED, 2026-09-09, against the live database: `db.execute()` resolves
 * to `{ command, rowCount, oid, rows, fields, … }`. `Array.isArray` is false and there
 * is no `Symbol.iterator`. Both failures reproduce verbatim — array-destructuring the
 * object gives "(intermediate value) is not iterable", and calling `.map` on it gives
 * "rows.map is not a function".
 *
 * ## Why the compiler did not catch it, and why that is the interesting part
 *
 * `as unknown as any[]` is not a description of the value — it is the two-step cast
 * TypeScript requires precisely BECAUSE the value is not an array. A single `as any[]`
 * is rejected; going via `unknown` overrules the rejection. So the type system
 * identified all twenty of these correctly and was silenced twenty times.
 *
 * Every affected endpoint was dead on arrival — 500 on the first request, always.
 * Among them: the fraud review queue, its stats, the compliance audit log, the STR
 * register, the admin user list, the card-sync and vault dashboards, and the support
 * SLA report. Nobody had reported most of them, which is its own finding: an admin
 * screen nobody has opened is indistinguishable from one that works.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { rowsOf } from "../dbRows";

const SRC = path.resolve(__dirname, "..");

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const sourceFiles = (() => {
  const out: string[] = [];
  (function walk(dir: string) {
    for (const entry of fs.readdirSync(dir)) {
      const p = path.join(dir, entry);
      if (fs.statSync(p).isDirectory()) {
        if (entry !== "__tests__" && entry !== "node_modules") walk(p);
      } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
        out.push(p);
      }
    }
  })(SRC);
  return out;
})();

describe("rowsOf — the one place that knows the driver's shape", () => {
  it("takes the rows out of a pg QueryResult", () => {
    /*
     * The fixture is the real shape, with the fields the live probe reported, so a
     * future driver that nests rows differently fails here rather than in an admin
     * screen that silently shows nothing.
     */
    const queryResult = {
      command: "SELECT",
      rowCount: 2,
      oid: null,
      rows: [{ total: 7 }, { total: 9 }],
      fields: [],
    };
    expect(rowsOf(queryResult)).toEqual([{ total: 7 }, { total: 9 }]);
  });

  it("supports the destructuring that used to throw", () => {
    const [first] = rowsOf({ rows: [{ total: 7 }] });
    expect(first).toEqual({ total: 7 });
  });

  it("passes a bare array through, for drivers that return one", () => {
    const rows = [{ id: 1 }];
    expect(rowsOf(rows)).toBe(rows);
  });

  it("answers with an empty array, never undefined, for anything else", () => {
    /*
     * Callers do `rows.map(…)` and `const [row] = …` immediately. Returning
     * undefined would move the same crash one line down.
     */
    expect(rowsOf(undefined)).toEqual([]);
    expect(rowsOf(null)).toEqual([]);
    expect(rowsOf({ rowCount: 0 })).toEqual([]);
    expect(rowsOf({ rows: null })).toEqual([]);
  });

  it("distinguishes 'no rows' from 'no result' without pretending either is a row", () => {
    expect(rowsOf({ rows: [] })).toEqual([]);
    const [missing] = rowsOf({ rows: [] });
    expect(missing).toBeUndefined();
  });
});

describe("no source file casts a query result into an array", () => {
  it("has files to scan (an empty sweep would pass forever)", () => {
    expect(sourceFiles.length).toBeGreaterThan(100);
  });

  it("contains no `as unknown as any[]` on an execute call", () => {
    /*
     * The exact expression that hid this, banned outright. It has no legitimate use
     * here: if a value really is an array the cast is unnecessary, and if it is not,
     * the cast is the bug. Comments are stripped first so the docblocks explaining
     * the rule — including this file's — cannot register as breaking it.
     */
    const offenders: string[] = [];
    for (const file of sourceFiles) {
      const code = codeOnly(fs.readFileSync(file, "utf8"));
      if (/as unknown as any\[\]/.test(code)) offenders.push(path.relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });

  it("has every raw-query binding read through executeRows or .rows", () => {
    /*
     * A call-site sweep rather than a spot check, because the defect was never one
     * bad line — it was one misunderstanding applied twenty times, in five different
     * route groups, by someone who had no reason to doubt it. A test that pins the
     * fraud query alone would have left nineteen live crashes in place.
     */
    const misuse: string[] = [];
    for (const file of sourceFiles) {
      const lines = codeOnly(fs.readFileSync(file, "utf8")).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i]!.match(
          /(?:const|let)\s+(\[?[\w\s,:\]]+?)\s*(?::\s*any)?\s*=\s*await\s+(?:db|tx|client)\.execute\(/,
        );
        if (!m) continue;
        const binding = m[1]!.trim();
        const name = binding.replace(/[[\]]/g, "").split(",")[0]!.trim();
        const after = lines.slice(i + 1, i + 15).join("\n");
        const readsResult = new RegExp(`\\b${name}\\b\\s*(?:\\?\\.|\\.)\\s*(?:rows|rowCount)\\b`).test(after);
        const treatedAsArray =
          binding.startsWith("[") ||
          new RegExp(`\\b${name}\\s*\\.\\s*(?:map|filter|forEach|slice|reduce|some|every|find|length)\\b`).test(after) ||
          new RegExp(`of\\s+${name}\\b`).test(after) ||
          new RegExp(`\\b${name}\\s*\\[\\s*0\\s*\\]`).test(after);
        if (treatedAsArray && !readsResult) {
          misuse.push(`${path.relative(SRC, file)}:${i + 1} — ${binding}`);
        }
      }
    }
    expect(misuse).toEqual([]);
  });

  it("still finds the pattern it is looking for, so the sweep is not vacuous", () => {
    /*
     * The sweep above can only fail; this proves it can also see. If `executeRows`
     * were deleted and every call site rewritten some other way, the two assertions
     * above would pass while asserting nothing.
     */
    const routes = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
    const converted = routes.match(/await executeRows\(sql`/g) ?? [];
    expect(converted.length).toBeGreaterThanOrEqual(19);
  });
});
