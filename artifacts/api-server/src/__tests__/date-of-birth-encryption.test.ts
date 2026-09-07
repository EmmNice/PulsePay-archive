/**
 * Date of birth encrypted at rest.
 *
 * ## What must be true
 *
 * `users.bvn_encrypted` and `users.nin_encrypted` were AES-256-GCM encrypted while
 * `users.date_of_birth` sat beside them in the clear. A date of birth is identity
 * data — half of a BVN match attempt, and one of the standard knowledge-based answers
 * for taking over a bank account by phone — so a dump that protected the BVN and
 * handed over the date of birth was protecting the wrong half of the same record.
 *
 * Encrypting it is three lines. The risk is entirely in the READ paths, and it is a
 * risk this codebase has already been bitten by twice:
 *
 *   - `users.gender` had no column, so `provisionPsbWallet()` read `undefined` every
 *     time, `toPsbGender()` threw, and the caller swallowed it and told the customer
 *     their account was "being created". No customer could get an account number.
 *   - `buildOnboardingStatus()` carries a comment recording that treating an ABSENT
 *     PROPERTY as a missing value routed every customer into onboarding, because some
 *     callers select narrowly.
 *
 * Splitting the value into a second column re-creates that shape exactly. So these
 * tests pin four things:
 *
 *   1. The value survives a round trip, and the ciphertext is real AES-GCM.
 *   2. A row that was never migrated still reads (legacy plaintext fallback), and a
 *      write always clears the plaintext column rather than leaving a stale copy.
 *   3. "Could not read it" is never reported as "the customer does not have one" —
 *      a narrow projection is `unknown`, a rotated key is `unreadable`, and only a
 *      genuinely empty pair of columns is `absent`.
 *   4. No projection in the codebase reads the plaintext column without the
 *      encrypted one, enforced statically, because that mistake is silent at runtime
 *      and its symptom is an outage rather than an error.
 *
 * The migration runs against real Postgres (PGlite): its guarantee is that plaintext
 * is nulled in the SAME transaction that writes the ciphertext, and asserting that
 * against a fake would be testing the fake.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";

// A real 64-hex key, so the encrypt/decrypt path is genuine AES-256-GCM rather than
// the deterministic development fallback.
process.env.KYC_ENCRYPTION_KEY ??= "b".repeat(64);
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const pglite = new PGlite();

/**
 * A `pg`-shaped pool over PGlite.
 *
 * `rowCount` is mapped from PGlite's `affectedRows` because the migration reports how
 * many rows it touched and that number is the only externally visible evidence that
 * the stray-plaintext cleanup ran at all.
 */
async function run(sql: string, params?: unknown[]) {
  const result = await pglite.query(sql, params as any[]);
  return { rows: result.rows as any[], rowCount: (result as any).affectedRows ?? result.rows.length };
}

const fakePool = {
  query: run,
  connect: async () => ({ query: run, release: () => {} }),
};

vi.mock("../db", () => ({ pool: fakePool, get db() { return null; } }));

const { decryptPii, encryptPii, looksLikePiiCiphertext } = await import("../piiCrypto");
const {
  dateOfBirthWritePatch,
  describeDateOfBirthProblem,
  readDateOfBirth,
  resolveDateOfBirth,
} = await import("../userDateOfBirth");
const { runDobEncryptionMigration } = await import("../migrate_dob_encryption");
const { SECRET_USER_FIELDS, toSafeUser } = await import("../safeUser");

const SRC = path.join(__dirname, "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
}

/** Strip comments, so a guard cannot be satisfied or tripped by prose. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * The text of the object literal opened at `from`, brace-matched.
 *
 * Used instead of a fixed character window so that "is a date of birth assigned in
 * THIS `.set({ ... })`" is answered exactly, rather than by whatever happened to sit
 * within a few hundred characters of it.
 */
function objectLiteralAt(text: string, from: number): string {
  const open = text.indexOf("{", from);
  if (open === -1) return "";
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

/** Every TypeScript file under src/ plus the operator scripts, with their paths. */
function sourceFiles(): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = [];
  const roots = [SRC, path.join(SRC, "..", "scripts")];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist") continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        // Test fixtures legitimately construct partial rows.
        if (full.includes("__tests__")) continue;
        out.push({ rel: path.relative(SRC, full), text: fs.readFileSync(full, "utf8") });
      }
    };
    walk(root);
  }
  return out;
}

describe("the value round-trips, and what is stored is really encrypted", () => {
  it("writes ciphertext and reads back the same date", () => {
    const patch = dateOfBirthWritePatch("1994-04-12");

    expect(patch.dateOfBirthEncrypted).not.toContain("1994");
    expect(looksLikePiiCiphertext(patch.dateOfBirthEncrypted)).toBe(true);
    expect(decryptPii(patch.dateOfBirthEncrypted)).toBe("1994-04-12");
    expect(readDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: patch.dateOfBirthEncrypted }))
      .toBe("1994-04-12");
  });

  it("uses a fresh IV per write, so two customers with the same birthday are not linkable", () => {
    /*
     * The reason this matters at all: with a fixed IV, AES-GCM ciphertext is
     * deterministic, and `WHERE date_of_birth_encrypted = $1` becomes a working
     * equality search over supposedly protected data. Anyone with read access could
     * group customers by birthday, and confirm a guessed date for a named customer,
     * without holding the key.
     */
    const a = dateOfBirthWritePatch("1994-04-12").dateOfBirthEncrypted;
    const b = dateOfBirthWritePatch("1994-04-12").dateOfBirthEncrypted;

    expect(a).not.toBe(b);
    expect(decryptPii(a)).toBe(decryptPii(b));
  });

  it("always clears the plaintext column in the same patch", () => {
    /*
     * Writing only the ciphertext is the subtle version of not doing this at all: every
     * customer who already had a date of birth and then updated it would keep the old
     * plaintext value on the row — and those are the rows someone is most likely to
     * look at.
     */
    const patch = dateOfBirthWritePatch("1990-01-01");
    expect(patch.dateOfBirth).toBeNull();
    expect(Object.keys(patch).sort()).toEqual(["dateOfBirth", "dateOfBirthEncrypted"]);
  });

  it("detects tampering rather than returning a wrong date", () => {
    // GCM is authenticated; that is why it was chosen. Flipping a ciphertext byte must
    // fail the auth tag, not silently produce a different birthday.
    const [iv, tag, body] = dateOfBirthWritePatch("1994-04-12").dateOfBirthEncrypted.split(":");
    const flipped = body.slice(0, -2) + (body.slice(-2) === "00" ? "11" : "00");

    const resolution = resolveDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: `${iv}:${tag}:${flipped}` });
    expect(resolution.status).toBe("unreadable");
  });
});

describe("a row that has not been migrated still works", () => {
  it("falls back to the legacy plaintext column", () => {
    // This is what lets the change ship before the backfill finishes, instead of
    // needing a flag day where reads and writes must switch at the same instant.
    const resolution = resolveDateOfBirth({ dateOfBirth: "1985-07-30", dateOfBirthEncrypted: null });

    expect(resolution).toEqual({ status: "resolved", value: "1985-07-30", at: "plaintext" });
  });

  it("prefers the ciphertext when a half-migrated row carries both", () => {
    const encrypted = encryptPii("1994-04-12");
    const resolution = resolveDateOfBirth({ dateOfBirth: "1970-01-01", dateOfBirthEncrypted: encrypted });

    expect(resolution).toEqual({ status: "resolved", value: "1994-04-12", at: "encrypted" });
  });

  it("still returns a readable legacy value when the ciphertext will not decrypt", () => {
    /*
     * A rotated key plus an un-nulled plaintext column: the plaintext is the only
     * readable copy, and returning nothing would strand a customer whose date of birth
     * is sitting right there.
     */
    const resolution = resolveDateOfBirth({
      dateOfBirth: "1985-07-30",
      dateOfBirthEncrypted: "aa:bb:cc",
    });

    expect(resolution).toEqual({ status: "resolved", value: "1985-07-30", at: "plaintext" });
  });

  it("decrypts ciphertext that was written into the plaintext column by mistake", () => {
    /*
     * Defensive, and cheap. If some future write path sets the wrong column, the
     * failure should be a log line rather than 9PSB receiving a 100-character hex blob
     * in the `dateOfBirth` field of a wallet-opening request.
     */
    const resolution = resolveDateOfBirth({ dateOfBirth: encryptPii("1994-04-12") });

    expect(resolution).toEqual({ status: "resolved", value: "1994-04-12", at: "encrypted" });
  });
});

describe("'cannot read it' is never reported as 'the customer has not got one'", () => {
  it("reports a narrow projection as unknown, not absent", () => {
    /*
     * THE bug this whole module exists to prevent. A `db.select({ id, email })` has no
     * date-of-birth property at all. Calling that "absent" tells a fully-onboarded
     * customer to go and add a date of birth they supplied months ago, and refuses to
     * open their wallet — silently, with no error anywhere.
     */
    expect(resolveDateOfBirth({ id: "u1" } as any).status).toBe("unknown");
    expect(resolveDateOfBirth(null).status).toBe("unknown");
    expect(resolveDateOfBirth(undefined).status).toBe("unknown");
  });

  it("reports a genuinely empty pair of columns as absent", () => {
    // Both projected, both empty: the customer really has not given one. This is the
    // only case in which the onboarding prompt is the correct response.
    expect(resolveDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: null }).status).toBe("absent");
    expect(resolveDateOfBirth({ dateOfBirth: "", dateOfBirthEncrypted: "" }).status).toBe("absent");
    expect(resolveDateOfBirth({ dateOfBirth: null }).status).toBe("absent");
  });

  it("reports a rotated key as unreadable, and says so in words an operator can act on", () => {
    const resolution = resolveDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: "aa:bb:cc" });
    expect(resolution.status).toBe("unreadable");

    /*
     * The wording carries the operational difference. "unreadable" means restore the
     * key and every affected customer is fine; "absent" means go and ask the customer.
     * Conflating them sends an operator looking for a data-entry problem during a
     * key-management incident.
     */
    const words = describeDateOfBirthProblem(resolution, "somewhere")!;
    expect(words).toMatch(/KYC_ENCRYPTION_KEY/);
    expect(words).toMatch(/NOT lost/);

    expect(describeDateOfBirthProblem({ status: "unknown" }, "somewhere")).toMatch(
      /projected neither/,
    );
    expect(describeDateOfBirthProblem({ status: "resolved", value: "x", at: "encrypted" }, "x")).toBeNull();
  });

  it("readDateOfBirth collapses every failure to null, because its callers cannot act on the difference", () => {
    // Deliberate: the provider boundary already refuses an empty date loudly and
    // specifically. Throwing from a getter would turn a profile screen into a 500.
    expect(readDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: "aa:bb:cc" })).toBeNull();
    expect(readDateOfBirth({} as any)).toBeNull();
    expect(readDateOfBirth({ dateOfBirth: null })).toBeNull();
  });
});

describe("the response sanitiser", () => {
  it("never ships the ciphertext, and gives the customer their own date back", () => {
    /*
     * Compatibility with clients that are already installed. The shipped apps read
     * `user.dateOfBirth` on the profile screen and to pre-fill the "request a
     * correction" form; without this they would show "Not provided" to every customer
     * who has a date of birth. The fix has to be on this side.
     */
    expect(SECRET_USER_FIELDS).toContain("dateOfBirthEncrypted");

    const safe = toSafeUser({
      id: "u1",
      dateOfBirth: null,
      dateOfBirthEncrypted: encryptPii("1994-04-12"),
    });

    expect(safe.dateOfBirth).toBe("1994-04-12");
    expect(safe).not.toHaveProperty("dateOfBirthEncrypted");
  });

  it("leaves a narrow row alone rather than inventing a null", () => {
    /*
     * Fourteen call sites serialise a user and some of them select narrowly. Setting
     * `dateOfBirth: null` on a row that never carried either column would state a fact
     * the row does not contain — the same absent-property-as-absent-value error, moved
     * into the sanitiser.
     */
    const safe = toSafeUser({ id: "u1", email: "a@b.c" });
    expect(safe).not.toHaveProperty("dateOfBirth");
  });

  it("reports an undecryptable date as null rather than leaking ciphertext to the client", () => {
    const safe = toSafeUser({ id: "u1", dateOfBirth: null, dateOfBirthEncrypted: "aa:bb:cc" });
    expect(safe.dateOfBirth).toBeNull();
  });
});

describe("the migration, against real Postgres", () => {
  beforeAll(async () => {
    await pglite.exec(`
      CREATE TABLE users (
        id varchar PRIMARY KEY,
        date_of_birth varchar,
        postal_code                   varchar
      );
    `);
  });

  beforeEach(async () => {
    await pglite.exec(`DELETE FROM users;`);
  });

  async function usersRows() {
    const { rows } = await run(
      `SELECT id, date_of_birth, date_of_birth_encrypted FROM users ORDER BY id`,
    );
    return rows as Array<{ id: string; date_of_birth: string | null; date_of_birth_encrypted: string | null }>;
  }

  it("encrypts every plaintext date and nulls the plaintext column", async () => {
    await pglite.exec(`
      INSERT INTO users (id, date_of_birth) VALUES
        ('u1', '1994-04-12'),
        ('u2', '1985-07-30');
    `);

    const result = await runDobEncryptionMigration();
    expect(result.encrypted).toBe(2);

    const rows = await usersRows();
    for (const row of rows) {
      expect(row.date_of_birth).toBeNull();
      expect(row.date_of_birth_encrypted).toBeTruthy();
      expect(looksLikePiiCiphertext(row.date_of_birth_encrypted!)).toBe(true);
    }
    expect(decryptPii(rows[0].date_of_birth_encrypted!)).toBe("1994-04-12");
    expect(decryptPii(rows[1].date_of_birth_encrypted!)).toBe("1985-07-30");
  });

  it("is idempotent — a second run does nothing", async () => {
    await pglite.exec(`INSERT INTO users (id, date_of_birth) VALUES ('u1', '1994-04-12');`);

    await runDobEncryptionMigration();
    const afterFirst = await usersRows();

    const second = await runDobEncryptionMigration();
    expect(second.encrypted).toBe(0);
    expect(second.straysCleared).toBe(0);

    // Byte-identical: a re-encrypt would change the ciphertext and prove the run was
    // not a no-op. Repeated container restarts must not rewrite this column.
    expect(await usersRows()).toEqual(afterFirst);
  });

  it("never double-encrypts a value that is already ciphertext", async () => {
    /*
     * Recoverability. A value encrypted twice cannot be read back without knowing how
     * many times it happened, and the migration runs on every boot — so getting this
     * wrong once would be unrecoverable rather than merely wrong.
     */
    const already = encryptPii("1994-04-12");
    await run(`INSERT INTO users (id, date_of_birth) VALUES ('u1', $1)`, [already]);

    await runDobEncryptionMigration();

    const [row] = await usersRows();
    expect(row.date_of_birth_encrypted).toBe(already);
    expect(decryptPii(row.date_of_birth_encrypted!)).toBe("1994-04-12");
  });

  it("clears stray plaintext left beside existing ciphertext", async () => {
    // The interrupted-previous-run case. The ciphertext is authoritative, so the
    // plaintext is redundant — and redundant plaintext is the thing being removed.
    const encrypted = encryptPii("1994-04-12");
    await run(
      `INSERT INTO users (id, date_of_birth, date_of_birth_encrypted) VALUES ('u1', '1994-04-12', $1)`,
      [encrypted],
    );

    const result = await runDobEncryptionMigration();

    expect(result.straysCleared).toBe(1);
    const [row] = await usersRows();
    expect(row.date_of_birth).toBeNull();
    expect(row.date_of_birth_encrypted).toBe(encrypted);
  });

  it("leaves a customer with no date of birth untouched", async () => {
    await pglite.exec(`INSERT INTO users (id, date_of_birth) VALUES ('u1', NULL), ('u2', '');`);

    const result = await runDobEncryptionMigration();

    expect(result.encrypted).toBe(0);
    for (const row of await usersRows()) expect(row.date_of_birth_encrypted).toBeNull();
  });

  it("refuses to run with a fallback key, and says the column is safe to leave", async () => {
    /*
     * The trap `kyc.ts` documents for the BVN: encrypting with the development key
     * produces ciphertext that passes any "is the PII encrypted?" review and is
     * decryptable by anyone holding this repository — and here it would have destroyed
     * the plaintext first, so it could not be redone with a real key.
     */
    await pglite.exec(`INSERT INTO users (id, date_of_birth) VALUES ('u1', '1994-04-12');`);
    const key = process.env.KYC_ENCRYPTION_KEY;
    process.env.KYC_ENCRYPTION_KEY = "too-short";
    try {
      await expect(runDobEncryptionMigration()).rejects.toThrow(/KYC_ENCRYPTION_KEY/);
    } finally {
      process.env.KYC_ENCRYPTION_KEY = key;
    }

    // Nothing touched: the date of birth is still readable via the legacy fallback.
    const [row] = await usersRows();
    expect(row.date_of_birth).toBe("1994-04-12");
    expect(row.date_of_birth_encrypted).toBeNull();
  });
});

describe("the narrow-projection mistake cannot reach production", () => {
  it("no query reads the plaintext column without the encrypted one", () => {
    /*
     * A static check because the runtime symptom is silence. A projection that selects
     * `users.dateOfBirth` alone returns a row whose date of birth reads as missing, and
     * the consequence is a customer routed back into onboarding and a wallet that never
     * opens — no exception, no log, nothing that points at the select.
     *
     * The window is generous rather than exact: this is looking for a forgotten
     * sibling, not parsing TypeScript.
     */
    const offenders: string[] = [];
    for (const { rel, text } of sourceFiles()) {
      const code = codeOnly(text);
      // `dateOfBirthSource` is a separate, non-sensitive column and must not be caught.
      const pattern = /users\.dateOfBirth(?!Encrypted)(?!Source)/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(code))) {
        const window = code.slice(Math.max(0, match.index - 900), match.index + 900);
        if (!window.includes("users.dateOfBirthEncrypted")) {
          const line = code.slice(0, match.index).split("\n").length;
          offenders.push(`${rel}:${line}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("every write of a date of birth goes through dateOfBirthWritePatch", () => {
    /*
     * There are exactly three paths that store a customer's date of birth, and each one
     * must clear the plaintext column as it writes. Naming them individually rather
     * than pattern-matching, because "which code writes this column" is the question
     * whose answer must not quietly grow a fourth entry.
     *
     *   onboarding.ts             — the self-entered date, before a BVN exists
     *   routes.ts                 — the BVN-verified date, which is authoritative
     *   routes.ts                 — the same, on the resumable OTP path
     *   profileChangeRequests.ts  — an approved correction, applied by an admin
     *
     * The fourth was missed on the first pass and found by the brace-matching guard
     * below, which is the argument for having both: this list is what someone reads,
     * and that guard is what notices when the list is wrong.
     */
    expect(read("onboarding.ts")).toContain("dateOfBirthWritePatch(dob.value)");
    expect(read("routes/routes.ts")).toContain("dateOfBirthWritePatch(dateOfBirth)");
    expect(read("routes/routes.ts")).toContain("dateOfBirthWritePatch(pendingIdentity.dateOfBirth)");
    expect(read("profileChangeRequests.ts")).toContain("dateOfBirthWritePatch(change.to)");
  });

  it("no update or insert on `users` assigns the plaintext column", () => {
    /*
     * The write patch is only a guarantee if it is the only writer, and the previous
     * test proves the three known sites use it — not that a fourth has not appeared.
     *
     * So this looks at the actual write statements: every `update(users).set({ ... })`
     * and `insert(users).values({ ... })` in the codebase, brace-matched, asserting that
     * none of them assigns `dateOfBirth` to anything but `null`. Scoped to `users`
     * because the provider adapters take a `dateOfBirth` parameter and the
     * identity-session table has its own encrypted column — both legitimate, and both
     * of which a looser check flagged.
     */
    const offenders: string[] = [];
    for (const { rel, text } of sourceFiles()) {
      const code = codeOnly(text);
      const pattern = /\.(?:update|insert)\(users\)\s*\n?\s*\.(?:set|values)\(/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(code))) {
        const literal = objectLiteralAt(code, match.index + match[0].length - 1);
        const assignment = /(^|[\s,{])dateOfBirth:\s*(?!null)(\S+)/m.exec(literal);
        if (assignment) {
          const line = code.slice(0, match.index).split("\n").length;
          offenders.push(`${rel}:${line} → dateOfBirth: ${assignment[2]}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("the three write paths all clear the plaintext column, whatever they set", () => {
    /*
     * The property the patch exists for, asserted on the patch rather than on its
     * callers: there is no argument for which it returns ciphertext without also
     * nulling the plaintext. If that were ever separable, a caller could spread only
     * half of it.
     */
    for (const date of ["1994-04-12", "1900-01-01", "2006-12-31"]) {
      const patch = dateOfBirthWritePatch(date);
      expect(patch.dateOfBirth).toBeNull();
      expect(decryptPii(patch.dateOfBirthEncrypted)).toBe(date);
    }
  });
});
