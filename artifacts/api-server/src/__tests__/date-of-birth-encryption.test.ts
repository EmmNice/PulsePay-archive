import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";

process.env.KYC_ENCRYPTION_KEY ??= "b".repeat(64);
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const pglite = new PGlite();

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

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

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

    // The plaintext must not be present in any form. (Checking for the bare substring "1994"
    // failed at random: hex ciphertext contains any given four digits about once in 1,500 writes.)
    expect(patch.dateOfBirthEncrypted).not.toContain("1994-04-12");
    expect(patch.dateOfBirthEncrypted).not.toContain(Buffer.from("1994-04-12").toString("hex"));
    expect(looksLikePiiCiphertext(patch.dateOfBirthEncrypted)).toBe(true);
    expect(decryptPii(patch.dateOfBirthEncrypted)).toBe("1994-04-12");
    expect(readDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: patch.dateOfBirthEncrypted }))
      .toBe("1994-04-12");
  });

  it("uses a fresh IV per write, so two customers with the same birthday are not linkable", () => {
    const a = dateOfBirthWritePatch("1994-04-12").dateOfBirthEncrypted;
    const b = dateOfBirthWritePatch("1994-04-12").dateOfBirthEncrypted;

    expect(a).not.toBe(b);
    expect(decryptPii(a)).toBe(decryptPii(b));
  });

  it("always clears the plaintext column in the same patch", () => {
    const patch = dateOfBirthWritePatch("1990-01-01");
    expect(patch.dateOfBirth).toBeNull();
    expect(Object.keys(patch).sort()).toEqual(["dateOfBirth", "dateOfBirthEncrypted"]);
  });

  it("detects tampering rather than returning a wrong date", () => {
    const [iv, tag, body] = dateOfBirthWritePatch("1994-04-12").dateOfBirthEncrypted.split(":");
    const flipped = body.slice(0, -2) + (body.slice(-2) === "00" ? "11" : "00");

    const resolution = resolveDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: `${iv}:${tag}:${flipped}` });
    expect(resolution.status).toBe("unreadable");
  });
});

describe("a row that has not been migrated still works", () => {
  it("falls back to the legacy plaintext column", () => {
    const resolution = resolveDateOfBirth({ dateOfBirth: "1985-07-30", dateOfBirthEncrypted: null });

    expect(resolution).toEqual({ status: "resolved", value: "1985-07-30", at: "plaintext" });
  });

  it("prefers the ciphertext when a half-migrated row carries both", () => {
    const encrypted = encryptPii("1994-04-12");
    const resolution = resolveDateOfBirth({ dateOfBirth: "1970-01-01", dateOfBirthEncrypted: encrypted });

    expect(resolution).toEqual({ status: "resolved", value: "1994-04-12", at: "encrypted" });
  });

  it("still returns a readable legacy value when the ciphertext will not decrypt", () => {
    const resolution = resolveDateOfBirth({
      dateOfBirth: "1985-07-30",
      dateOfBirthEncrypted: "aa:bb:cc",
    });

    expect(resolution).toEqual({ status: "resolved", value: "1985-07-30", at: "plaintext" });
  });

  it("decrypts ciphertext that was written into the plaintext column by mistake", () => {
    const resolution = resolveDateOfBirth({ dateOfBirth: encryptPii("1994-04-12") });

    expect(resolution).toEqual({ status: "resolved", value: "1994-04-12", at: "encrypted" });
  });
});

describe("'cannot read it' is never reported as 'the customer has not got one'", () => {
  it("reports a narrow projection as unknown, not absent", () => {
    expect(resolveDateOfBirth({ id: "u1" } as any).status).toBe("unknown");
    expect(resolveDateOfBirth(null).status).toBe("unknown");
    expect(resolveDateOfBirth(undefined).status).toBe("unknown");
  });

  it("reports a genuinely empty pair of columns as absent", () => {
    expect(resolveDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: null }).status).toBe("absent");
    expect(resolveDateOfBirth({ dateOfBirth: "", dateOfBirthEncrypted: "" }).status).toBe("absent");
    expect(resolveDateOfBirth({ dateOfBirth: null }).status).toBe("absent");
  });

  it("reports a rotated key as unreadable, and says so in words an operator can act on", () => {
    const resolution = resolveDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: "aa:bb:cc" });
    expect(resolution.status).toBe("unreadable");

    const words = describeDateOfBirthProblem(resolution, "somewhere")!;
    expect(words).toMatch(/KYC_ENCRYPTION_KEY/);
    expect(words).toMatch(/NOT lost/);

    expect(describeDateOfBirthProblem({ status: "unknown" }, "somewhere")).toMatch(
      /projected neither/,
    );
    expect(describeDateOfBirthProblem({ status: "resolved", value: "x", at: "encrypted" }, "x")).toBeNull();
  });

  it("readDateOfBirth collapses every failure to null, because its callers cannot act on the difference", () => {
    expect(readDateOfBirth({ dateOfBirth: null, dateOfBirthEncrypted: "aa:bb:cc" })).toBeNull();
    expect(readDateOfBirth({} as any)).toBeNull();
    expect(readDateOfBirth({ dateOfBirth: null })).toBeNull();
  });
});

describe("the response sanitiser", () => {
  it("never ships the ciphertext, and gives the customer their own date back", () => {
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

    expect(await usersRows()).toEqual(afterFirst);
  });

  it("never double-encrypts a value that is already ciphertext", async () => {
    const already = encryptPii("1994-04-12");
    await run(`INSERT INTO users (id, date_of_birth) VALUES ('u1', $1)`, [already]);

    await runDobEncryptionMigration();

    const [row] = await usersRows();
    expect(row.date_of_birth_encrypted).toBe(already);
    expect(decryptPii(row.date_of_birth_encrypted!)).toBe("1994-04-12");
  });

  it("clears stray plaintext left beside existing ciphertext", async () => {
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
    await pglite.exec(`INSERT INTO users (id, date_of_birth) VALUES ('u1', '1994-04-12');`);
    const key = process.env.KYC_ENCRYPTION_KEY;
    process.env.KYC_ENCRYPTION_KEY = "too-short";
    try {
      await expect(runDobEncryptionMigration()).rejects.toThrow(/KYC_ENCRYPTION_KEY/);
    } finally {
      process.env.KYC_ENCRYPTION_KEY = key;
    }

    const [row] = await usersRows();
    expect(row.date_of_birth).toBe("1994-04-12");
    expect(row.date_of_birth_encrypted).toBeNull();
  });
});

describe("the narrow-projection mistake cannot reach production", () => {
  it("no query reads the plaintext column without the encrypted one", () => {
    const offenders: string[] = [];
    for (const { rel, text } of sourceFiles()) {
      const code = codeOnly(text);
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
    expect(read("onboarding.ts")).toContain("dateOfBirthWritePatch(dob.value)");
    expect(read("routes/routes.ts")).toContain("dateOfBirthWritePatch(dateOfBirth)");
    expect(read("routes/routes.ts")).toContain("dateOfBirthWritePatch(pendingIdentity.dateOfBirth)");
    expect(read("profileChangeRequests.ts")).toContain("dateOfBirthWritePatch(change.to)");
  });

  it("no update or insert on `users` assigns the plaintext column", () => {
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
    for (const date of ["1994-04-12", "1900-01-01", "2006-12-31"]) {
      const patch = dateOfBirthWritePatch(date);
      expect(patch.dateOfBirth).toBeNull();
      expect(decryptPii(patch.dateOfBirthEncrypted)).toBe(date);
    }
  });
});
