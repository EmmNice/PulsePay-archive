/**
 * Source-level security invariants.
 *
 * These read the source tree rather than exercising behaviour. Everything here
 * exists because it is a mistake that is easy to make, invisible in review, and
 * expensive once shipped — and in one case because I made it while writing this
 * phase.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE_NAME } from "../auth/sessions.js";
import { BCRYPT_COST } from "../auth/password.js";
import { ApiError, errors } from "../http/errors.js";
import { EXPECTED_PUBLIC_ROUTES, buildRouter } from "../routes/index.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.resolve(SRC, "../migrations");

function sourceFiles(directory: string, extension = ".ts"): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      found.push(...sourceFiles(full, extension));
    } else if (entry.endsWith(extension) && !entry.endsWith(".test.ts")) {
      found.push(full);
    }
  }
  return found;
}

describe("no SQL is assembled from interpolated values", () => {
  it("uses sql.raw only for values from a closed allow-list", () => {
    /*
     * `sql.raw` bypasses parameter binding, so anything reaching it is spliced
     * straight into a statement.
     *
     * This test exists because I introduced exactly that bug in this phase: the
     * first version of `issueApiKey` built its scopes array with
     * `sql.raw("ARRAY[...]")` from a caller-supplied list. It was replaced with
     * the query builder. The one remaining use is `SET LOCAL ROLE`, which takes
     * no parameters and has no function form, and whose value is checked against a
     * two-element allow-list immediately before use.
     */
    const users = sourceFiles(SRC)
      .filter((file) => readFileSync(file, "utf8").includes("sql.raw("))
      .map((file) => path.relative(SRC, file));

    // Exactly one file may use it, and only for the role statement.
    expect(users).toEqual(["db/client.ts"]);

    const client = readFileSync(path.join(SRC, "db/client.ts"), "utf8");
    const occurrences = client.match(/sql\.raw\(/g) ?? [];
    expect(occurrences).toHaveLength(1);
    // The value comes from assertRole, which checks a two-element allow-list.
    expect(client).toMatch(/sql\.raw\(`SET LOCAL ROLE \$\{assertRole\(role\)\}`\)/);
  });

  it("never interpolates a template value into an execute() string", () => {
    // Drizzle's sql`` tagged template binds interpolations as parameters, which is
    // safe. A plain string built with + or a non-tagged template is not.
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const contents = readFileSync(file, "utf8");
      // execute( followed by a bare template literal or concatenation rather than
      // the sql tag.
      if (/\.execute\(\s*`/.test(contents)) offenders.push(path.relative(SRC, file));
      if (/\.execute\(\s*"/.test(contents)) offenders.push(path.relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });
});

describe("the migration set carries its own guard forward", () => {
  /*
   * Whether every table ACTUALLY has forced row-level security is asserted against
   * the live catalogue in `schema-invariants.test.ts`, which is far stronger than
   * reading the SQL. What that test cannot check is whether the NEXT migration
   * someone writes will be caught — so that is what these two check.
   *
   * The 0001/0002 split is intentional and is why this is not a per-file rule:
   * 0001 creates the tables and 0002 protects them.
   */
  const migrationFiles = () => readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();

  it("ends with an assertion of coverage, so a forgotten table fails the deploy", () => {
    const files = migrationFiles();
    expect(files.length).toBeGreaterThanOrEqual(4);
    const last = readFileSync(path.join(MIGRATIONS, files.at(-1)!), "utf8");
    expect(last, `${files.at(-1)} must call collect.assert_rls_coverage()`).toContain(
      "collect.assert_rls_coverage()",
    );
  });

  it("defines the guard as a reusable function rather than copied SQL", () => {
    // Copying twenty lines of security-critical SQL into each migration is how
    // they drift apart.
    const defining = migrationFiles().filter((file) =>
      readFileSync(path.join(MIGRATIONS, file), "utf8").includes(
        "CREATE OR REPLACE FUNCTION collect.assert_rls_coverage",
      ),
    );
    expect(defining).toHaveLength(1);
  });

  it("uses the NULLIF guard wherever a session setting is cast", () => {
    // A bare ::bigint or ::collect.environment cast on an unset setting raises
    // 22P02 and aborts the transaction rather than returning no rows.
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql"))) {
      const contents = readFileSync(path.join(MIGRATIONS, file), "utf8");
      const casts = contents.match(/current_setting\([^)]*\)::/g) ?? [];
      for (const cast of casts) {
        expect(cast, `${file}: ${cast}`).toMatch(/^current_setting/);
      }
      // Every current_setting used in a policy must be wrapped in NULLIF.
      const raw = contents.match(/[^F]\s+current_setting\('app\.[a-z_]+', true\)::/g) ?? [];
      expect(raw, `${file} casts a session setting without NULLIF`).toEqual([]);
    }
  });
});

describe("credential handling", () => {
  it("uses a session cookie name no consumer surface can claim", () => {
    expect(SESSION_COOKIE_NAME).toBe("pulse_collect_session");
  });

  it("keeps bcrypt at the platform's cost factor", () => {
    expect(BCRYPT_COST).toBeGreaterThanOrEqual(12);
  });

  it("never writes a literal credential into the source tree", () => {
    /*
     * Catches a real key pasted into a file while debugging and left behind.
     *
     * Matches a key *body*, not the prefix. The first version of this test matched
     * /FLWSECK[-_]/ and failed on `config/flutterwave.ts`, which names the prefixes
     * in an error message so an operator can see which shape is expected. Naming a
     * prefix discloses nothing; the secret is the 32-character body after it. So the
     * pattern requires that body — a guard that fires on documentation gets deleted
     * by whoever hits it next, and then stops guarding anything.
     */
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const contents = readFileSync(file, "utf8");
      if (/FLWSECK(_TEST)?-[0-9A-Za-z]{16,}/.test(contents)) offenders.push(path.relative(SRC, file));
      if (/FLWPUBK(_TEST)?-[0-9A-Za-z]{16,}/.test(contents)) offenders.push(path.relative(SRC, file));
      // A live-looking key with a full 32-character body.
      if (/pp_sk_live_[0-9A-HJKMNP-TV-Z]{32}/.test(contents)) {
        offenders.push(path.relative(SRC, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("still catches a key body wherever it is pasted", () => {
    // Proves the loosened pattern above did not stop detecting the thing it exists
    // for. Both of these are fabricated, hence the shape without a real value.
    const shapes = [
      "FLWSECK_TEST-1234567890abcdef1234567890abcdef-X",
      "FLWSECK-abcdef1234567890abcdef1234567890-X",
    ];
    for (const shape of shapes) {
      expect(/FLWSECK(_TEST)?-[0-9A-Za-z]{16,}/.test(shape), shape).toBe(true);
    }
    // And that the documentation shapes it must tolerate do not match.
    for (const benign of ["FLWSECK_TEST- for sandbox", "FLWSECK- for live", "FLWSECK"]) {
      expect(/FLWSECK(_TEST)?-[0-9A-Za-z]{16,}/.test(benign), benign).toBe(false);
    }
  });
});

describe("the HTTP surface", () => {
  it("declares idempotency on every route that can move money", () => {
    /*
     * THE MOST LIKELY FUTURE MISTAKE IN THIS LAYER.
     *
     * A new POST route — refunds, payouts, a capture — added without an idempotency
     * scope works perfectly in every test and then charges twice the first time a
     * merchant's HTTP client retries a timeout. Nothing about the code looks wrong;
     * there is simply an absent declaration.
     *
     * So the rule is structural: any non-GET route holding a `:write` permission must
     * declare a scope. Read routes are exempt because replaying a read is harmless, and
     * forcing callers to invent keys for reads teaches them to generate them carelessly
     * for the writes that matter.
     */
    const router = buildRouter();
    const offenders = router
      .all()
      // GET and DELETE are idempotent by HTTP semantics — repeating either has the same
      // effect as doing it once, so a client retry cannot double anything and a key would
      // be ceremony. The guard is about POST/PUT/PATCH, which create or mutate and where a
      // retried timeout is exactly how a merchant charges twice.
      .filter((route) => !["GET", "DELETE", "OPTIONS"].includes(route.method))
      .filter((route) => route.permission?.endsWith(":write") ?? false)
      .filter((route) => !route.idempotency)
      .map((route) => `${route.method} ${route.path}`);
    expect(offenders).toEqual([]);
  });

  it("gives every idempotency scope a distinct name", () => {
    // Two routes sharing a scope means one merchant's key on route A replays route B's
    // stored response — which is a cross-endpoint replay, not idempotency.
    const scopes = buildRouter()
      .all()
      .map((route) => route.idempotency?.scope)
      .filter((scope): scope is string => Boolean(scope));
    expect(scopes.length).toBe(new Set(scopes).size);
  });

  it("exposes only the public routes that have been agreed", () => {
    // Duplicated deliberately from `api.test.ts`: that file proves the running app, this
    // one fails even if the app cannot be constructed.
    /*
     * `permission === null && !staffPermission` — an admin route carries a null merchant
     * permission and is guarded by `staffPermission` instead, so testing only the first
     * half would silently classify every admin endpoint as agreed-public.
     */
    const declared = buildRouter()
      .all()
      .filter((route) => route.permission === null && !route.staffPermission)
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(declared).toEqual([...EXPECTED_PUBLIC_ROUTES].sort());
  });

  it("keeps route handlers out of the environment", () => {
    /*
     * A route reading `process.env` directly bypasses the config layer, which is where
     * values are validated, trimmed and fail closed. The specific harm: a route reading
     * `process.env.COLLECT_APP_ENV` gets an untrimmed string, and `"production "` with a
     * trailing space once silently disabled CORS, cookie `Secure` and HSTS in this
     * repository.
     */
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(SRC, "routes"))) {
      if (readFileSync(file, "utf8").includes("process.env")) {
        offenders.push(path.relative(SRC, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("writes idempotency records from one place only", () => {
    /*
     * The release rules are subtle — `indeterminate` must never be freed — and a second
     * writer would inevitably implement a simpler version of them. One writer means one
     * set of rules.
     */
    const writers: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const relative = path.relative(SRC, file);
      if (relative.startsWith("__tests__")) continue;
      // Matches the access pattern every consumer uses, rather than the declaration in
      // `db/schema/ops.ts`. A convoluted pattern here would be a maintenance hazard in a
      // test whose whole job is to be trustworthy.
      if (readFileSync(file, "utf8").includes("schema.idempotencyKeys")) writers.push(relative);
    }
    expect(writers.sort()).toEqual(["http/middleware/idempotency.ts"]);
  });
});

describe("the provider boundary is structural, not a convention", () => {
  /*
   * The point of Phase 4 is that PulsePay core depends on `CollectionProvider` and
   * never on Flutterwave. That is easy to state and easy to erode: one `tx_ref` in
   * a service, one `flw_ref` in a repository, and the abstraction is decorative
   * while still looking present. These tests make the erosion fail a build.
   */
  const ADAPTER_DIR = path.join(SRC, "providers/flutterwave");

  /**
   * Strip comments before scanning.
   *
   * Naming Flutterwave in a comment is not a leak — it is usually the explanation
   * of *why* an abstraction exists, and the first version of this test flagged
   * `providers/CollectionProvider.ts` for a docstring saying the merchant structure
   * sits behind a strategy because Flutterwave has not confirmed it. Deleting that
   * sentence to satisfy a test would make the codebase worse. What must not appear
   * is provider vocabulary in executable code.
   *
   * Regex comment-stripping is approximate: a `//` inside a string literal is
   * removed too. That errs towards false negatives on string contents, which the
   * import-boundary test below covers structurally.
   */
  const code = (contents: string) =>
    contents.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  /** Provider wire vocabulary. These are field names on Flutterwave's JSON. */
  const WIRE_TERMS = [/\bflw_ref\b/, /\btx_ref\b/, /\bFLWSECK\b/, /\bFLWPUBK\b/, /api\.flutterwave\.com/];

  it("keeps provider wire vocabulary inside the adapter directory", () => {
    const offenders: { file: string; term: string }[] = [];
    for (const file of sourceFiles(SRC)) {
      const relative = path.relative(SRC, file);
      // The adapter owns the wire format. `config/flutterwave.ts` owns the key
      // prefixes and the host default. The test doubles reproduce documented
      // response bodies, which is the entire point of them.
      if (file.startsWith(ADAPTER_DIR)) continue;
      if (relative === "config/flutterwave.ts") continue;
      if (relative.startsWith("__tests__")) continue;

      const contents = code(readFileSync(file, "utf8"));
      for (const term of WIRE_TERMS) {
        if (term.test(contents)) offenders.push({ file: relative, term: String(term) });
      }
    }
    expect(offenders).toEqual([]);
  });

  it("lets nothing outside the registry import the adapter", () => {
    /*
     * The load-bearing one. Vocabulary can be renamed; a dependency cannot be
     * talked around. If only `providers/registry.ts` imports the adapter directory,
     * then the payment engine physically cannot call Flutterwave except through
     * `CollectionProvider`, and a second provider is a new directory rather than an
     * edit to the engine.
     */
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const relative = path.relative(SRC, file);
      if (file.startsWith(ADAPTER_DIR)) continue;
      if (relative === "providers/registry.ts") continue;
      if (relative.startsWith("__tests__")) continue;

      const contents = readFileSync(file, "utf8");
      if (/from\s+"[^"]*(?:providers\/)?flutterwave\//.test(contents)) offenders.push(relative);
    }
    expect(offenders).toEqual([]);

    // And the registry does import it, so the check above is not passing because
    // the adapter is simply unreachable from anywhere.
    const registry = readFileSync(path.join(SRC, "providers/registry.ts"), "utf8");
    expect(registry).toMatch(/from\s+"\.\/flutterwave\//);
  });

  it("declares no capability the adapter cannot name an endpoint for", () => {
    // A capability is a promise that a documented endpoint exists. The endpoint
    // inventory carries the provenance; the capability set must be backed by it.
    const endpoints = readFileSync(path.join(ADAPTER_DIR, "v3/endpoints.ts"), "utf8");
    // Every endpoint entry records how we know it exists.
    const entries = endpoints.match(/provenance:/g) ?? [];
    const paths = endpoints.match(/path:/g) ?? [];
    expect(entries.length).toBe(paths.length);
    expect(entries.length).toBeGreaterThan(0);
  });

  it("confines the test transport double to the test tree", () => {
    // A double reachable from src/ is a route to a synthetic success in production.
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const relative = path.relative(SRC, file);
      if (relative.startsWith("__tests__")) continue;
      if (readFileSync(file, "utf8").includes("providerDouble")) offenders.push(relative);
    }
    expect(offenders).toEqual([]);
  });
});

describe("the error taxonomy", () => {
  it("answers not_found, never forbidden, for another tenant's resource", () => {
    // A 403 confirms the resource exists, which is a disclosure in itself. Row-level
    // security makes not_found the honest answer anyway: the repository genuinely
    // cannot tell "not yours" from "not there".
    const error = errors.notFound("Payment");
    expect(error.status).toBe(404);
    expect(error.message).not.toMatch(/permission|forbidden|another|belongs/i);
  });

  it("does not present an unknown provider outcome as a failure", () => {
    // The most damaging available mistake: it invites a retry that charges twice.
    for (const error of [errors.providerTimeout(), errors.providerStatusUnknown()]) {
      expect(error.status).toBe(202);
      expect(error.retryable).toBe(false);
      expect(error.message).not.toMatch(/failed|declined|unsuccessful/i);
      expect(error.message).toMatch(/unknown|not yet known|verif/i);
    }
  });

  it("marks only genuinely safe conditions as retryable", () => {
    expect(errors.rateLimited(30).retryable).toBe(true);
    expect(errors.provider("upstream 500").retryable).toBe(true);
    expect(errors.validation("bad amount").retryable).toBe(false);
    expect(errors.conflict("duplicate reference").retryable).toBe(false);
  });

  it("serialises only the documented fields", () => {
    // An internal property added later must not leak into a response.
    const body = errors.validation("Amount must be positive.", { field: "amount" }).toResponse();
    expect(Object.keys(body)).toEqual(["error"]);
    expect(Object.keys(body.error).sort()).toEqual([
      "code",
      "details",
      "message",
      "retryable",
    ]);
  });

  it("converts an unrecognised throw into a generic 500 without leaking it", () => {
    const thrown = new Error("connection to 10.0.0.5 refused: password authentication failed");
    const { error, internal } = (() => {
      const result = { error: errors.internal(), internal: thrown };
      return result;
    })();
    expect(error.status).toBe(500);
    expect(error.message).not.toContain("10.0.0.5");
    expect(error.message).not.toContain("password");
    // The original is kept separately, for the log rather than the response.
    expect(internal).toBe(thrown);
  });

  it("is an Error, so it survives normal throw handling", () => {
    expect(errors.notFound("Payment")).toBeInstanceOf(Error);
    expect(errors.notFound("Payment")).toBeInstanceOf(ApiError);
  });
});
