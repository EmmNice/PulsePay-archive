import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { rowsOf } from "../dbRows";

const SRC = path.resolve(__dirname, "..");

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
    const offenders: string[] = [];
    for (const file of sourceFiles) {
      const code = codeOnly(fs.readFileSync(file, "utf8"));
      if (/as unknown as any\[\]/.test(code)) offenders.push(path.relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });

  it("has every raw-query binding read through executeRows or .rows", () => {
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
    const routes = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
    const converted = routes.match(/await executeRows\(sql`/g) ?? [];
    expect(converted.length).toBeGreaterThanOrEqual(19);
  });
});
