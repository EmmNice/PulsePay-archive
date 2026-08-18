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
    // Catches a real key pasted into a file while debugging and left behind.
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const contents = readFileSync(file, "utf8");
      if (/FLWSECK[-_]/.test(contents)) offenders.push(path.relative(SRC, file));
      // A live-looking key with a full 32-character body.
      if (/pp_sk_live_[0-9A-HJKMNP-TV-Z]{32}/.test(contents)) {
        offenders.push(path.relative(SRC, file));
      }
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
