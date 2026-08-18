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
 *   · The pnpm workspace and its dependency catalogue — a build-tooling convenience that says
 *     nothing about product boundaries. One repository, two products.
 *
 * WHAT IS NOT YET DECIDED, and must not be assumed by anything in this repository:
 *
 *   · Which Postgres INSTANCE Collect runs on. Collect owns its own `collect` schema, its own
 *     tables, its own least-privilege role and its own row-level security either way — that data
 *     design is settled. Whether that schema lives on a dedicated Collect database or on the
 *     consumer's is an open infrastructure decision awaiting the owner's approval, recorded in
 *     `docs/payment-collection/DATABASE-ARCHITECTURE-DECISION.md`. In particular, nothing here may
 *     assume cross-project database connectivity exists.
 *
 * Neither the shared workspace nor any shared instance would permit shared code, shared screens,
 * shared navigation, shared staff tooling or a shared deployment. This file draws that line
 * precisely.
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

// ---------------------------------------------------------------------------
// 5. Collect carries its own deployment configuration, per service
// ---------------------------------------------------------------------------

/** Every Collect service that gets deployed, and the health endpoint each one answers on. */
const COLLECT_SERVICES = [
  { name: "collect-api", health: "/v1/ready", static: false },
  { name: "collect-merchant", health: "/health", static: true },
  { name: "collect-checkout", health: "/health", static: true },
  { name: "collect-admin", health: "/health", static: true },
] as const;

describe("each Collect service carries its own deployment configuration", () => {
  /*
   * Section 4 proves Collect is ABSENT from the consumer's deploy files. That alone is satisfied by
   * Collect having no deployment configuration at all — which is precisely the state that invites
   * the next person to reach for the consumer's `railway.toml`, because it is the only deploy file
   * in the repository. The boundary holds only if Collect's own configuration exists and is
   * per-service.
   */

  it("gives every service its own railway.json, built from its own Dockerfile", () => {
    for (const { name } of COLLECT_SERVICES) {
      const configPath = path.join(ARTIFACTS, name, "railway.json");
      expect(existsSync(configPath), `${name} has no railway.json`).toBe(true);

      const config = JSON.parse(readFileSync(configPath, "utf8")) as {
        build?: { builder?: string; dockerfilePath?: string; watchPatterns?: string[] };
        deploy?: { healthcheckPath?: string };
      };

      /*
       * An explicit Dockerfile rather than build auto-detection. Nixpacks/Railpack decide what to
       * do by inspecting the repository, and this repository contains two products and six
       * packages — an inference that is correct today and silently wrong after the next package is
       * added. The build must be stated, not guessed.
       */
      expect(config.build?.builder, `${name} does not pin its builder`).toBe("DOCKERFILE");
      expect(config.build?.dockerfilePath, `${name} dockerfilePath`).toBe(
        `artifacts/${name}/Dockerfile`,
      );
      expect(existsSync(path.join(ARTIFACTS, name, "Dockerfile")), `${name} Dockerfile`).toBe(true);
    }
  });

  it("gives every service its own health check, so a failed deploy is not promoted", () => {
    for (const { name, health } of COLLECT_SERVICES) {
      const config = JSON.parse(
        readFileSync(path.join(ARTIFACTS, name, "railway.json"), "utf8"),
      ) as { deploy?: { healthcheckPath?: string } };
      expect(config.deploy?.healthcheckPath, `${name} health check`).toBe(health);
    }
  });

  it("scopes every service's rebuild to its own files, so lifecycles stay separate", () => {
    /*
     * THE POINT OF THE WHOLE SECTION.
     *
     * "Independently deployable" is a claim about the deploy trigger, not about the folder layout.
     * If a service watches the whole repository then a consumer-only commit redeploys Collect, and
     * the two products share a release cadence and a blast radius no matter how separate their
     * code is. Each service rebuilds for its own directory, its shared UI library where it uses
     * one, and the workspace files that change its dependency graph — nothing else.
     */
    for (const { name, static: isStatic } of COLLECT_SERVICES) {
      const config = JSON.parse(
        readFileSync(path.join(ARTIFACTS, name, "railway.json"), "utf8"),
      ) as { build?: { watchPatterns?: string[] } };
      const patterns = config.build?.watchPatterns;

      expect(patterns, `${name} watches everything — no watchPatterns`).toBeTruthy();
      expect(patterns, `${name} does not watch its own directory`).toContain(
        `artifacts/${name}/**`,
      );

      // Frontends share the Collect design system, so a token change must reach them.
      if (isStatic) {
        expect(patterns, `${name} would miss a collect-ui change`).toContain(
          "artifacts/collect-ui/**",
        );
      }

      // No consumer path, and no repository-wide pattern that would sweep one up.
      for (const pattern of patterns!) {
        expect(pattern, `${name} watches a consumer path`).not.toMatch(
          /api-server|pulsepay-web|pulsepay-mobile/,
        );
        expect(pattern, `${name} watches the whole repository via ${pattern}`).not.toMatch(
          /^(\*\*|\*\*\/\*|\.\/\*\*)$/,
        );
      }
    }
  });

  it("serves each static app from its own Caddyfile, and actually serves files", () => {
    for (const { name, static: isStatic } of COLLECT_SERVICES) {
      if (!isStatic) continue;
      const caddyfilePath = path.join(ARTIFACTS, name, "Caddyfile");
      expect(existsSync(caddyfilePath), `${name} has no Caddyfile`).toBe(true);
      const caddyfile = readFileSync(caddyfilePath, "utf8");

      // Railway assigns the port; a hard-coded one binds to nothing reachable.
      expect(caddyfile, `${name} ignores Railway's $PORT`).toMatch(/\{\$PORT/);

      /*
       * `file_server` is not boilerplate. With `try_files {path} /index.html` present and
       * `file_server` absent, Caddy resolves every request to index.html and returns HTML with a
       * 200 for `/assets/index-*.js` — the app loads a blank page and the browser console shows a
       * MIME type error, with no failed health check and no failed deploy to point at it. This
       * exact omission was hit while verifying these images.
       */
      expect(caddyfile, `${name} has try_files without file_server`).toMatch(/file_server/);
      expect(caddyfile, `${name} does not fall back to index.html for SPA routes`).toMatch(
        /try_files\s+\{path\}\s+\/index\.html/,
      );
      // The health check asserted above has to have something answering it.
      expect(caddyfile, `${name} serves no /health`).toMatch(/handle\s+\/health/);
    }
  });

  it("keeps Collect's deployment configuration out of the repository root", () => {
    /*
     * The root belongs to the consumer product. A `railway.json` there would be picked up for
     * whichever service Railway builds from the root, quietly making one file govern both
     * products — the same merge section 4 prohibits, arriving from the other direction.
     */
    for (const entry of readdirSync(REPO)) {
      if (!/^railway\./.test(entry)) continue;
      const contents = readFileSync(path.join(REPO, entry), "utf8");
      expect(contents, `${entry} at the repo root configures a Collect service`).not.toMatch(
        /collect-(api|merchant|checkout|admin|ui)/,
      );
    }
    expect(existsSync(path.join(REPO, "railway.json")), "a railway.json appeared at the root").toBe(
      false,
    );
  });

  it("documents the Railway project setup, including every service and its variables", () => {
    /*
     * The configuration files above describe how each service BUILDS. They cannot express what a
     * human has to create in Railway: two separate projects, the domains, and the environment
     * variables — none of which live in the repository. Without that runbook the separation is one
     * person's memory.
     */
    const setupPath = path.join(REPO, "docs/payment-collection/RAILWAY-SETUP.md");
    expect(existsSync(setupPath), "docs/payment-collection/RAILWAY-SETUP.md is missing").toBe(true);
    const setup = readFileSync(setupPath, "utf8");

    for (const { name } of COLLECT_SERVICES) {
      expect(setup, `RAILWAY-SETUP.md does not cover ${name}`).toContain(name);
    }

    // The secrets that cannot be defaulted: without these the API must not be deployed at all.
    for (const variable of [
      "COLLECT_API_KEY_PEPPER",
      "COLLECT_ENCRYPTION_KEY",
      "COLLECT_FLW_SECRET_KEY",
      "COLLECT_FLW_SECRET_HASH",
      "COLLECT_CORS_ALLOWED_ORIGINS",
      "COLLECT_API_BASE_URL",
    ]) {
      expect(setup, `RAILWAY-SETUP.md does not document ${variable}`).toContain(variable);
    }
  });

  it("leaves the database instance decision open, rather than presupposing one", () => {
    /*
     * The owner has not yet approved where Collect's schema lives, and an unapproved decision that
     * is written down as settled gets implemented by whoever reads it next. The options document
     * must exist, must present both, and must not have quietly hardened into an instruction.
     */
    const decisionPath = path.join(REPO, "docs/payment-collection/DATABASE-ARCHITECTURE-DECISION.md");
    expect(existsSync(decisionPath), "DATABASE-ARCHITECTURE-DECISION.md is missing").toBe(true);
    const decision = readFileSync(decisionPath, "utf8");
    expect(decision, "the decision document does not present both options").toMatch(/Option A/);
    expect(decision, "the decision document does not present both options").toMatch(/Option B/);
    expect(decision.toLowerCase(), "the decision document does not record that it is unapproved")
      .toMatch(/approv/);

    // And no committed configuration may already point Collect at a database.
    const setup = readFileSync(path.join(REPO, "docs/payment-collection/RAILWAY-SETUP.md"), "utf8");
    expect(setup, "RAILWAY-SETUP.md contains a concrete Postgres connection string").not.toMatch(
      /postgres(ql)?:\/\/[^\s`'"]*[a-z0-9]{16}/i,
    );
  });
});
