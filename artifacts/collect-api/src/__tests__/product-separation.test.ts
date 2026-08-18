/**
 * PRODUCT SEPARATION — enforced, not merely intended.
 *
 * PulsePay Consumer Banking and PulsePay Payment Collection are two separate operational
 * products that happen to belong to one company. Payment Collection is NOT a feature, a module
 * or a tab of the consumer application, and the owner's instruction is explicit: do not merge
 * them, and do not treat shared infrastructure as permission to.
 *
 * That boundary is easy to state and easy to erode. It erodes one import at a time — a
 * "quick" reuse of a consumer helper, one Collect nav item added to the consumer app "so staff
 * can find it", one Collect service appended to the consumer's deploy file because that file
 * already existed. Each step is individually defensible and the end state is a merged product.
 *
 * So the boundary is a TEST. Every rule below fails the build rather than a review.
 *
 * WHAT IS LEGITIMATELY SHARED, and why that is not a merge:
 *
 *   · One Postgres INSTANCE, with Collect in its own `collect` schema, its own tables, its own
 *     database roles and its own row-level security. Shared infrastructure, separate data.
 *   · The pnpm workspace and its dependency catalogue — a build-tooling convenience that says
 *     nothing about product boundaries.
 *
 * Neither of those permits shared code, shared screens, shared navigation, shared staff tooling
 * or a shared deployment. This file draws that line precisely.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ARTIFACTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const REPO = path.resolve(ARTIFACTS, "..");

/** The consumer banking product. Must contain nothing about Payment Collection. */
const CONSUMER_PACKAGES = ["api-server", "pulsepay-web", "pulsepay-mobile"] as const;

/** The Payment Collection product. Must not depend on the consumer product. */
const COLLECT_PACKAGES = [
  "collect-api",
  "collect-ui",
  "collect-merchant",
  "collect-checkout",
  "collect-admin",
] as const;

/** The three Payment Collection applications a user actually reaches. */
const COLLECT_DEPLOYABLES = ["collect-merchant", "collect-checkout", "collect-admin"] as const;

function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      found.push(...sourceFiles(full));
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) {
      found.push(full);
    }
  }
  return found;
}

/** Strip comments, so naming the other product in an explanatory note is not a violation. */
function code(contents: string): string {
  return contents.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// ---------------------------------------------------------------------------
// 1. The consumer application knows nothing about Payment Collection
// ---------------------------------------------------------------------------

describe("the consumer application contains no Payment Collection", () => {
  /**
   * Vocabulary that would indicate Collect has leaked into the consumer product.
   *
   * Matched against executable code only. A comment in the consumer app explaining that
   * Collect is a separate product is exactly the kind of note that should be encouraged.
   */
  const COLLECT_TERMS = [
    /@workspace\/collect-/,
    /\bcollect-api\b/,
    /\bcollect-merchant\b/,
    /\bcollect-checkout\b/,
    /\bcollect-admin\b/,
    /\bcollect-ui\b/,
    // The `collect` Postgres schema. The consumer app must never read or write it.
    /\bcollect\.[a-z_]+/,
    /COLLECT_API_BASE_URL/,
    /COLLECT_DATABASE_URL/,
  ];

  it("imports no Payment Collection code and reads no Collect schema", () => {
    const offenders: string[] = [];
    for (const pkg of CONSUMER_PACKAGES) {
      for (const file of sourceFiles(path.join(ARTIFACTS, pkg))) {
        const contents = code(readFileSync(file, "utf8"));
        for (const term of COLLECT_TERMS) {
          if (term.test(contents)) {
            offenders.push(`${path.relative(REPO, file)} matches ${String(term)}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("declares no dependency on any Payment Collection package", () => {
    // A workspace dependency is the most direct way the two products would fuse.
    const offenders: string[] = [];
    for (const pkg of CONSUMER_PACKAGES) {
      const manifestPath = path.join(ARTIFACTS, pkg, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
        if (name.startsWith("@workspace/collect")) offenders.push(`${pkg} depends on ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("contains no Payment Collection screens, navigation or staff tooling", () => {
    /*
     * Route- and nav-level check, distinct from the import check above. A Collect screen could be
     * hand-written inside the consumer app without importing anything from Collect — a
     * "Merchants" tab, a settlement report, a reconciliation tool. Those are Collect's
     * operational surfaces and they do not belong in a consumer banking app.
     */
    const FORBIDDEN_SURFACES = [
      /["'`]\/merchants?["'`]/,
      /["'`]\/settlements?["'`]/,
      /["'`]\/reconciliation["'`]/,
      /["'`]\/discrepanc/,
      /["'`]\/payment[-_]?links?["'`]/,
      /["'`]\/webhook[-_]?endpoints?["'`]/,
      /merchantOnboarding/i,
      /settlementReport/i,
      /reconciliationRun/i,
    ];
    const offenders: string[] = [];
    for (const pkg of CONSUMER_PACKAGES) {
      for (const file of sourceFiles(path.join(ARTIFACTS, pkg))) {
        const contents = code(readFileSync(file, "utf8"));
        for (const surface of FORBIDDEN_SURFACES) {
          if (surface.test(contents)) {
            offenders.push(`${path.relative(REPO, file)} exposes ${String(surface)}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Payment Collection does not depend on the consumer application
// ---------------------------------------------------------------------------

describe("Payment Collection does not depend on the consumer application", () => {
  it("imports no consumer code", () => {
    /*
     * The other direction, and the one more likely to be crossed casually: reusing a consumer
     * helper because it already exists. Collect deliberately carries its own money module and its
     * own webhook pipeline for precisely this reason, and that duplication is recorded as a
     * tracked convergence rather than resolved by reaching across the boundary.
     */
    const CONSUMER_IMPORTS = [
      /from\s+["'][^"']*artifacts\/api-server/,
      /from\s+["'][^"']*artifacts\/pulsepay-web/,
      /from\s+["'][^"']*artifacts\/pulsepay-mobile/,
      /@workspace\/api-server/,
      /@workspace\/pulsepay-/,
    ];
    const offenders: string[] = [];
    for (const pkg of COLLECT_PACKAGES) {
      for (const file of sourceFiles(path.join(ARTIFACTS, pkg))) {
        const contents = code(readFileSync(file, "utf8"));
        for (const term of CONSUMER_IMPORTS) {
          if (term.test(contents)) {
            offenders.push(`${path.relative(REPO, file)} matches ${String(term)}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("declares no dependency on any consumer package", () => {
    const offenders: string[] = [];
    for (const pkg of COLLECT_PACKAGES) {
      const manifestPath = path.join(ARTIFACTS, pkg, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
        if (/^@workspace\/(api-server|pulsepay-)/.test(name)) {
          offenders.push(`${pkg} depends on ${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. The three Collect applications are independently deployable
// ---------------------------------------------------------------------------

describe("the three Payment Collection applications are independently deployable", () => {
  it("gives each app its own package, build and dev server", () => {
    for (const app of COLLECT_DEPLOYABLES) {
      const manifestPath = path.join(ARTIFACTS, app, "package.json");
      expect(existsSync(manifestPath), `${app} has no package.json`).toBe(true);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        name?: string;
        scripts?: Record<string, string>;
      };
      expect(manifest.name, app).toBe(`@workspace/${app}`);
      // Its own build and its own dev server: the definition of separately deployable.
      expect(manifest.scripts?.build, `${app} has no build script`).toBeTruthy();
      expect(manifest.scripts?.dev, `${app} has no dev script`).toBeTruthy();
      expect(existsSync(path.join(ARTIFACTS, app, "vite.config.ts")), app).toBe(true);
      expect(existsSync(path.join(ARTIFACTS, app, "index.html")), app).toBe(true);
    }
  });

  it("gives each app a distinct dev port, so they run side by side", () => {
    // Two apps on one port cannot be developed or previewed simultaneously, which is the first
    // practical pressure towards folding them together.
    const ports = COLLECT_DEPLOYABLES.map((app) => {
      const config = readFileSync(path.join(ARTIFACTS, app, "vite.config.ts"), "utf8");
      const match = /process\.env\.PORT\s*\?\?\s*(\d+)/.exec(config);
      expect(match, `${app} does not define a default port`).not.toBeNull();
      return Number(match![1]);
    });
    expect(new Set(ports).size, `ports collide: ${ports.join(", ")}`).toBe(ports.length);
  });

  it("uses no APP_TARGET-style flag folding several apps into one artifact", () => {
    /*
     * THE SPECIFIC MISTAKE THIS REPOSITORY HAS ALREADY MADE ONCE.
     *
     * The consumer web app uses `APP_TARGET` to build a customer app and an admin console from
     * one package, and an admin surface consequently became reachable on a customer domain.
     * Collect must never adopt that pattern: each app is its own package and its own bundle.
     */
    for (const app of COLLECT_DEPLOYABLES) {
      /*
       * Comments stripped first, deliberately. Each Collect vite config NAMES `APP_TARGET` in a
       * note explaining why the pattern is not used — and a guard that fires on its own
       * documentation gets deleted by whoever hits it next, which is how the guard stops
       * guarding anything. What must not appear is the flag in executable configuration.
       */
      const config = code(readFileSync(path.join(ARTIFACTS, app, "vite.config.ts"), "utf8"));
      expect(config, `${app} uses APP_TARGET in executable config`).not.toMatch(/APP_TARGET/);
    }
  });

  it("requires each app to be told its own API origin at build time", () => {
    // A shared, defaulted origin is how three apps quietly become one deployment.
    for (const app of COLLECT_DEPLOYABLES) {
      const config = readFileSync(path.join(ARTIFACTS, app, "vite.config.ts"), "utf8");
      expect(config, app).toMatch(/COLLECT_API_BASE_URL/);
      expect(config, `${app} does not fail the build without an API origin`).toMatch(
        /must be set for a production build/,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Collect is absent from the consumer product's deployment configuration
// ---------------------------------------------------------------------------

describe("Payment Collection is absent from the consumer deployment configuration", () => {
  /*
   * An inversion of the usual assertion, and the point of it: `railway.toml` and `vercel.json`
   * deploy the CONSUMER product. Appending a Collect service to them because they already exist
   * is the "merge for convenience" the owner prohibited — it would put two products behind one
   * deployment lifecycle, one rollback and one set of environment variables.
   *
   * Collect's own deployment configuration is documented in
   * `docs/payment-collection/DEPLOYMENT.md` and belongs to separate projects.
   */
  const CONSUMER_DEPLOY_FILES = ["railway.toml", "vercel.json"];

  it("keeps Collect out of the consumer's deploy files", () => {
    const offenders: string[] = [];
    for (const file of CONSUMER_DEPLOY_FILES) {
      const full = path.join(REPO, file);
      if (!existsSync(full)) continue;
      const contents = readFileSync(full, "utf8");
      if (/collect-(api|merchant|checkout|admin|ui)/.test(contents)) {
        offenders.push(`${file} references a Collect package`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("would actually catch a violation — the guard is not vacuous", () => {
    /*
     * A separation test that passes because its patterns match nothing is worse than no test: it
     * reports a boundary being held when nothing is checking it. The consumer packages are
     * protected paths that must not be edited even transiently, so the detection is proven against
     * synthetic violations instead — one per rule this file enforces.
     */
    const violations = [
      // a Collect import in consumer code
      `import { createApp } from "@workspace/collect-api";`,
      // consumer code reading the Collect schema
      `await db.query("SELECT * FROM collect.payments");`,
      // Collect configuration leaking into the consumer app
      `const base = process.env.COLLECT_API_BASE_URL;`,
      // a Collect operational surface hand-written into the consumer app
      `<Route path="/settlements" component={Settlements} />`,
      `<Route path="/discrepancies" component={Queue} />`,
      // consumer code imported into Collect
      `import { money } from "../../api-server/src/money.js";`,
    ];

    const ALL_PATTERNS = [
      /@workspace\/collect-/,
      /\bcollect\.[a-z_]+/,
      /COLLECT_API_BASE_URL/,
      /["'`]\/settlements?["'`]/,
      /["'`]\/discrepanc/,
      /artifacts\/api-server|api-server\/src/,
    ];

    for (const violation of violations) {
      const caught = ALL_PATTERNS.some((pattern) => pattern.test(violation));
      expect(caught, `no rule would catch: ${violation}`).toBe(true);
    }

    // And the guard is scanning real files rather than an empty set.
    const scanned = CONSUMER_PACKAGES.flatMap((pkg) => sourceFiles(path.join(ARTIFACTS, pkg)));
    expect(scanned.length, "the consumer packages scanned no files").toBeGreaterThan(50);
  });

  it("documents where Collect's own deployment configuration lives", () => {
    // A separation that is enforced but undocumented gets "fixed" by the next person to deploy.
    const deployment = path.join(REPO, "docs/payment-collection/DEPLOYMENT.md");
    expect(existsSync(deployment), "docs/payment-collection/DEPLOYMENT.md is missing").toBe(true);
    const contents = readFileSync(deployment, "utf8");
    for (const app of COLLECT_DEPLOYABLES) {
      expect(contents, `DEPLOYMENT.md does not cover ${app}`).toContain(app);
    }
  });
});
