import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = new URL("..", import.meta.url).pathname;
const REPO = new URL("../../../..", import.meta.url).pathname;

const EXEMPT: Record<string, string> = {
  "email/__tests__/gallery.tool.test.ts":
    "a generator run by hand via pnpm email:gallery, not an assertion CI could fail",
};

function testFiles(dir = SRC, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...testFiles(full, prefix ? `${prefix}/${entry}` : entry));
    } else if (entry.endsWith(".test.ts")) {
      out.push(prefix ? `${prefix}/${entry}` : entry);
    }
  }
  return out;
}

function gateOf(relative: string): string | null {
  const source = readFileSync(join(SRC, relative), "utf8");
  if (!/\b(describe|it)\.skipIf\b/.test(source)) return null;

  const candidates = [...source.matchAll(/process\.env\.([A-Z0-9_]+)/g)]
    .map((m) => m[1]!)
    .filter((v) => v !== "DATABASE_URL" && v !== "NODE_ENV" && v !== "CI");
  return candidates[0] ?? null;
}

const gated = testFiles()
  .map((f) => ({ file: f, gate: gateOf(f) }))
  .filter((x): x is { file: string; gate: string } => x.gate !== null);

const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
const verify = readFileSync(join(REPO, "scripts/verify.sh"), "utf8");

function supplies(haystack: string, variable: string): boolean {
  return new RegExp(`${variable}(?![A-Za-z0-9_])`).test(haystack);
}

describe("every env-gated suite is actually run by something", () => {
  it("finds the gated suites, so this test cannot pass by finding none", () => {
    expect(gated.length).toBeGreaterThanOrEqual(3);
    expect(gated.map((g) => g.file)).toContain("__tests__/ledger-journal-concurrency.db.test.ts");
  });

  it("names each gated suite's variable in ci.yml, or exempts it with a reason", () => {
    const unwired = gated.filter(
      (g) => !(g.file in EXEMPT) && !supplies(ci, g.gate),
    );
    expect(
      unwired.map((g) => `${g.file} (needs ${g.gate})`),
      "These suites skip themselves unless an environment variable is set, and nothing in ci.yml sets " +
        "it — so they run nowhere. Add a CI job that provides it, or add them to EXEMPT with a reason.",
    ).toEqual([]);
  });

  it("runs the money-integrity gated suites in scripts/verify.sh too", () => {
    const financial = gated.filter((g) => !(g.file in EXEMPT) && /ledger|wallet|money|vas/i.test(g.file));
    expect(financial.length).toBeGreaterThan(0);
    for (const g of financial) {
      expect(
        supplies(verify, g.gate),
        `${g.file} is gated on ${g.gate}, which scripts/verify.sh never supplies — so the only gate ` +
          "that actually runs does not run it.",
      ).toBe(true);
    }
  });

  it("keeps the exemption list honest", () => {
    const stale = Object.keys(EXEMPT).filter((f) => !gated.some((g) => g.file === f));
    expect(stale, `EXEMPT entries that are no longer gated suites: ${stale.join(", ")}`).toEqual([]);
    for (const [file, reason] of Object.entries(EXEMPT)) {
      expect(reason.length, `${file} has no real reason recorded`).toBeGreaterThan(20);
    }
  });
});

describe("the financial proofs are named in the pipeline", () => {
  it("ci.yml runs the adversarial harness and the journal concurrency suite", () => {
    expect(ci).toContain("scripts/ledger-adversarial.cjs");
    expect(ci).toContain("ledger-journal-concurrency.db.test.ts");
    expect(ci).toContain("LEDGER_TEST_DATABASE_URL");
    expect(ci).toMatch(/services:[\s\S]*postgres/);
  });

  it("verify.sh runs them as well, and refuses to pass silently without them", () => {
    expect(verify).toContain("scripts/ledger-adversarial.cjs");
    expect(verify).toContain("ledger-journal-concurrency.db.test.ts");
    expect(verify).toMatch(/SKIPPED/);
    expect(verify).toMatch(/NOT proven|NOT establish/i);
  });
});
