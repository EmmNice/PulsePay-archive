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
 * WHAT IS EXPLICITLY NOT SHARED — decided 2026-08-18:
 *
 *   · The database. Collect has its OWN PostgreSQL in its own Railway project, carrying its own
 *     `collect` schema, its own `collect_app` least-privilege role and its own row-level security.
 *     The consumer's PostgreSQL is not shared with Collect, not proxied for it, and not
 *     reconfigured for it. Railway's private network is scoped to one project and environment, so
 *     cross-project database connectivity does not exist and must not be assumed — the only way to
 *     manufacture it is a public TCP proxy on the consumer's banking database, which is prohibited.
 *     Recorded in `docs/payment-collection/DATABASE-ARCHITECTURE-DECISION.md`.
 *
 * The shared workspace does not permit shared code, shared screens, shared navigation, shared staff
 * tooling or a shared deployment. This file draws that line precisely.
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

  it("records the approved database decision, with its reasoning intact", () => {
    /*
     * Option A is approved: Collect has its own PostgreSQL. The document must keep BOTH options and
     * the comparison that produced the choice — a decision record reduced to its conclusion is the
     * one that gets casually reversed, because the next person sees a preference rather than an
     * argument. The rejected option stays visible, marked rejected.
     */
    const decisionPath = path.join(REPO, "docs/payment-collection/DATABASE-ARCHITECTURE-DECISION.md");
    expect(existsSync(decisionPath), "DATABASE-ARCHITECTURE-DECISION.md is missing").toBe(true);
    const decision = readFileSync(decisionPath, "utf8");

    expect(decision, "the approved option is not recorded as approved").toMatch(
      /Option A APPROVED|OPTION A APPROVED/i,
    );
    expect(decision, "the rejected option was deleted rather than marked rejected").toMatch(
      /Option B/,
    );
    expect(decision.toLowerCase(), "the rejection is not recorded").toMatch(/reject/);
  });

  it("never points Collect at the consumer's database, and never opens a public proxy", () => {
    /*
     * THE RULE THE DECISION ACTUALLY CREATED.
     *
     * Collect's own database only stays "its own" while nothing reconfigures it into the consumer's.
     * The two ways that happens are both cheap to write and expensive to discover:
     *
     *   · pointing Collect's connection string at the consumer's database, and
     *   · enabling a public TCP proxy to make that reachable across Railway projects — which puts a
     *     database holding consumer banking data on the public internet.
     *
     * Both are prohibited. This checks the Collect sources and the deployment docs for either.
     */
    const offenders: string[] = [];

    // 1. Collect reads its own namespaced variables. A bare DATABASE_URL is Railway's
    //    auto-injected, project-shared one — reading it is how a service silently acquires
    //    whatever database happens to be nearby.
    const thisFile = fileURLToPath(import.meta.url);
    for (const pkg of COLLECT_PACKAGES) {
      for (const file of sourceFiles(path.join(ARTIFACTS, pkg))) {
        // This file names the forbidden variables in order to forbid them. Scanning itself would
        // make the guard fail on its own definition, and a guard that fails on itself gets deleted.
        if (file === thisFile) continue;
        const contents = code(readFileSync(file, "utf8"));
        if (/process\.env\.DATABASE_URL|["'`]DATABASE_URL["'`]/.test(contents)) {
          offenders.push(`${path.relative(REPO, file)} reads a non-namespaced DATABASE_URL`);
        }
        // The consumer's own database configuration must never be referenced from Collect.
        if (/PULSEPAY_DATABASE_URL|CONSUMER_DATABASE_URL/.test(contents)) {
          offenders.push(`${path.relative(REPO, file)} references the consumer's database config`);
        }
      }
    }

    // 2. No Collect deployment configuration may instruct anyone to enable a public TCP proxy.
    const deployDocs = [
      "docs/payment-collection/RAILWAY-SETUP.md",
      "docs/payment-collection/DEPLOYMENT.md",
    ];
    for (const relative of deployDocs) {
      const full = path.join(REPO, relative);
      if (!existsSync(full)) continue;
      for (const line of readFileSync(full, "utf8").split("\n")) {
        /*
         * Matched per line, and only where the proxy is being turned ON as an instruction.
         *
         * Both documents discuss the proxy at length precisely in order to say it stays disabled, so
         * a search for "enable ... TCP proxy" fires on the sentence that forbids it — which it did on
         * the first run, against "Do not enable the TCP proxy to run a migration." A guard that flags
         * its own documentation gets deleted by whoever hits it, so negated mentions are excluded and
         * only an actual instruction counts.
         */
        const mentionsEnabling = /\b(enable|enabling|turn on|switch on)\b[^.]{0,40}\bTCP proxy\b/i;
        const isNegated =
          /\b(do not|don't|never|must not|must never|cannot|not enable|rather than|instead of|without|prohibit|forbid|refus|stays? disabled|remains? disabled|leave (it )?disabled|would (have )?require)\b/i;
        if (mentionsEnabling.test(line) && !isNegated.test(line)) {
          offenders.push(`${relative} instructs enabling the TCP proxy: "${line.trim()}"`);
        }
      }
    }

    expect(offenders).toEqual([]);

    /*
     * Proof the rule above is not vacuous. Both of its patterns were narrowed to stop firing on the
     * documentation that forbids the proxy, and narrowing a guard is exactly how one stops catching
     * anything. So the real instruction, and the negated mention, are both checked here.
     */
    const detects = (line: string): boolean =>
      /\b(enable|enabling|turn on|switch on)\b[^.]{0,40}\bTCP proxy\b/i.test(line) &&
      !/\b(do not|don't|never|must not|must never|cannot|not enable|rather than|instead of|without|prohibit|forbid|refus|stays? disabled|remains? disabled|leave (it )?disabled|would (have )?require)\b/i.test(
        line,
      );

    expect(detects("Enable the TCP proxy on the consumer's PostgreSQL, then connect."), "would miss a real instruction").toBe(true);
    expect(detects("2. Turn on the TCP proxy so Collect can reach it."), "would miss a real instruction").toBe(true);
    expect(detects("**Do not enable the TCP proxy to run a migration.**"), "fires on its own prohibition").toBe(false);
    expect(detects("Leave the TCP proxy disabled."), "fires on its own prohibition").toBe(false);

    // And the variable scan reached real files rather than an empty set.
    const scanned = COLLECT_PACKAGES.flatMap((pkg) => sourceFiles(path.join(ARTIFACTS, pkg)));
    expect(scanned.length, "the Collect packages scanned no files").toBeGreaterThan(50);
  });

  it("commits no live database credential", () => {
    // A connection string in the repository is a leaked credential regardless of which database it
    // points at. The docs use placeholders; this proves they stayed placeholders.
    const REAL_CONNECTION_STRING = /postgres(ql)?:\/\/[^\s`'"]*[a-z0-9]{16}/i;
    const offenders: string[] = [];

    for (const relative of [
      "docs/payment-collection/RAILWAY-SETUP.md",
      "docs/payment-collection/DEPLOYMENT.md",
      "docs/payment-collection/DATABASE-ARCHITECTURE-DECISION.md",
    ]) {
      const full = path.join(REPO, relative);
      if (!existsSync(full)) continue;
      if (REAL_CONNECTION_STRING.test(readFileSync(full, "utf8"))) {
        offenders.push(`${relative} contains what looks like a real connection string`);
      }
    }

    for (const app of COLLECT_SERVICES) {
      const configPath = path.join(ARTIFACTS, app.name, "railway.json");
      if (!existsSync(configPath)) continue;
      const contents = readFileSync(configPath, "utf8");
      if (/postgres(ql)?:\/\//i.test(contents)) {
        offenders.push(`${app.name}/railway.json contains a connection string`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("ships a production build rather than running TypeScript through a dev loader", () => {
    /*
     * `collect-api` used to start with `tsx src/main.ts`. That forced devDependencies into the
     * running image — including `@electric-sql/pglite`, the WebAssembly Postgres the test suite runs
     * on — so the production artifact contained a second, embedded database. This asserts the
     * production entry point stays compiled output and does not quietly revert to a loader, which is
     * the easy thing to do the next time the build is inconvenient.
     */
    const manifest = JSON.parse(
      readFileSync(path.join(ARTIFACTS, "collect-api", "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };

    expect(manifest.scripts?.build, "collect-api has no build script").toBeTruthy();
    expect(manifest.scripts?.start, "collect-api start command").toMatch(/^node\s+dist\//);
    expect(manifest.scripts?.start, "collect-api starts through a TypeScript loader").not.toMatch(
      /tsx|ts-node/,
    );

    /*
     * And the build must stay `tsc`, not a bundler. `src/db/migrations/files.ts` locates the SQL
     * migrations by walking three levels up from its own module URL; `rootDir: src` / `outDir: dist`
     * keeps the emitted file at the same depth, so the path still resolves. A bundle flattened into
     * one file resolves it to a directory that does not exist, finds zero migrations, and reports
     * "already up to date" — a migration step that exits 0 having applied nothing.
     */
    const buildConfigPath = path.join(ARTIFACTS, "collect-api", "tsconfig.build.json");
    expect(existsSync(buildConfigPath), "collect-api has no tsconfig.build.json").toBe(true);
    const buildConfig = readFileSync(buildConfigPath, "utf8");
    expect(manifest.scripts?.build, "collect-api build does not use tsc").toMatch(/tsc\s+-p/);
    for (const option of ['"rootDir": "src"', '"outDir": "dist"']) {
      expect(buildConfig, `tsconfig.build.json must set ${option} to keep migration paths valid`)
        .toContain(option);
    }
    // Tests must be excluded, or the production build emits an import of a devDependency.
    expect(buildConfig, "tsconfig.build.json does not exclude tests").toMatch(/__tests__/);
  });
});
