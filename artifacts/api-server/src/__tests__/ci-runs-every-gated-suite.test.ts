/**
 * A SUITE GATED BEHIND AN ENVIRONMENT VARIABLE MUST HAVE SOMETHING THAT SETS IT.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * This repository has been bitten by the same fault three times:
 *
 *  1. `tier2-lifecycle.integration.test.ts` was gated behind `TIER2_LIFECYCLE_DB`, nothing set it, and
 *     it rotted to NINE failures out of twelve unnoticed. Its own CI job comment records this.
 *  2. `ledger-journal-concurrency.db.test.ts` and `scripts/ledger-adversarial.cjs` were gated behind
 *     `LEDGER_TEST_DATABASE_URL`, nothing set it, and they were the ONLY proofs of the overspend
 *     invariant under real concurrency. They ran nowhere at all.
 *  3. Both files carried a header saying the gating existed "so CI without a server stays green rather
 *     than silently not running" — which is a precise description of what was happening.
 *
 * The gating itself is right: these suites need a real PostgreSQL and must not fail on a laptop that
 * has none. What was missing is anything that noticed when nothing supplied the variable.
 *
 * So: every env-gated suite must be named in `.github/workflows/ci.yml`, or listed below as a
 * deliberate exemption with a reason somebody can argue with. Adding a new gated suite and forgetting
 * to wire it up now fails here, at the point of writing it, instead of silently never running.
 *
 * `scripts/verify.sh` is checked too, because Actions has never executed on this repository and that
 * script is currently the only gate that runs at all — a suite wired into CI alone would still be
 * running nowhere today.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = new URL("..", import.meta.url).pathname;
const REPO = new URL("../../../..", import.meta.url).pathname;

/**
 * Gated suites that deliberately have no CI job, with the reason.
 *
 * The bar for an entry here is that running it in CI would be meaningless, not that wiring it up is
 * inconvenient. A suite that asserts something about money does not belong in this list.
 */
const EXEMPT: Record<string, string> = {
  /*
   * Not a test of behaviour — a generator. It writes an HTML gallery of every email template to
   * `EMAIL_GALLERY_OUT` for a human to look at, and it is run on demand via the `email:gallery`
   * script. There is no assertion for CI to fail, and nothing about money.
   */
  "email/__tests__/gallery.tool.test.ts":
    "a generator run by hand via pnpm email:gallery, not an assertion CI could fail",
};

/** Every `*.test.ts` under src, relative to src. */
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

/**
 * The env var a suite is gated on, if it is gated.
 *
 * Looks for the `describe.skipIf` / `it.skipIf` form specifically, because that is what silently
 * reports success for work it did not do. A suite that THROWS without its variable is loud and needs
 * no guard.
 */
function gateOf(relative: string): string | null {
  const source = readFileSync(join(SRC, relative), "utf8");
  if (!/\b(describe|it)\.skipIf\b/.test(source)) return null;

  /*
   * The variable named in the ENABLED/URL expression the skip depends on. Deliberately narrow: the
   * point is to catch the "needs a server nobody provisions" shape, and `DATABASE_URL` is excluded
   * because every suite sets a dummy value for it at import time.
   */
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

/**
 * Does `haystack` supply exactly this variable?
 *
 * A plain `includes` is wrong here and was caught by mutating the workflow: renaming
 * `LEDGER_TEST_DATABASE_URL` to `LEDGER_TEST_DATABASE_URL_RENAMED` still satisfied `includes`, so the
 * guard passed while the suite ran nowhere — the precise failure it exists to detect, reproduced by
 * the detector itself. The variable must not be followed by another identifier character.
 */
function supplies(haystack: string, variable: string): boolean {
  return new RegExp(`${variable}(?![A-Za-z0-9_])`).test(haystack);
}

describe("every env-gated suite is actually run by something", () => {
  it("finds the gated suites, so this test cannot pass by finding none", () => {
    /*
     * A guard on the guard. If the detection breaks — a refactor renames `skipIf`, or the directory
     * walk misses a folder — this test would silently pass over an empty list, which is the exact
     * class of failure it exists to prevent.
     */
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
    /*
     * CI has never executed on this repository, so `verify.sh` is the only gate that runs. A financial
     * suite wired into CI alone would still be proving nothing today.
     */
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
    // An entry for a suite that is no longer gated, or no longer exists, is stale documentation about
    // what is deliberately missing — worse than none.
    const stale = Object.keys(EXEMPT).filter((f) => !gated.some((g) => g.file === f));
    expect(stale, `EXEMPT entries that are no longer gated suites: ${stale.join(", ")}`).toEqual([]);
    for (const [file, reason] of Object.entries(EXEMPT)) {
      expect(reason.length, `${file} has no real reason recorded`).toBeGreaterThan(20);
    }
  });
});

describe("the financial proofs are named in the pipeline", () => {
  it("ci.yml runs the adversarial harness and the journal concurrency suite", () => {
    // Named explicitly rather than inferred, because these two are the only checks that can speak to
    // "two simultaneous requests must never spend the same balance".
    expect(ci).toContain("scripts/ledger-adversarial.cjs");
    expect(ci).toContain("ledger-journal-concurrency.db.test.ts");
    expect(ci).toContain("LEDGER_TEST_DATABASE_URL");
    // With a real server to run them against.
    expect(ci).toMatch(/services:[\s\S]*postgres/);
  });

  it("verify.sh runs them as well, and refuses to pass silently without them", () => {
    expect(verify).toContain("scripts/ledger-adversarial.cjs");
    expect(verify).toContain("ledger-journal-concurrency.db.test.ts");
    // The skip must be loud: a gate that reports success for work it did not do is worse than no gate.
    expect(verify).toMatch(/SKIPPED/);
    expect(verify).toMatch(/NOT proven|NOT establish/i);
  });
});
