import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Migration file discovery.
 *
 * Files are named `NNNN_snake_case_name.sql`. The numeric prefix is the version
 * and must be unique and gapless-ordered; the name is documentation.
 */

export interface MigrationFile {
  readonly version: number;
  readonly name: string;
  readonly filename: string;
  readonly sql: string;
  /** SHA-256 of the file contents, so an edit to an applied migration is detectable. */
  readonly checksum: string;
}

const FILENAME_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function defaultMigrationsDirectory(): string {
  // src/db/migrations/files.ts -> package root -> migrations/
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../migrations");
}

export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

export function loadMigrationFiles(directory = defaultMigrationsDirectory()): MigrationFile[] {
  const entries = readdirSync(directory).filter((f) => f.endsWith(".sql"));

  const files = entries.map((filename) => {
    const match = FILENAME_PATTERN.exec(filename);
    if (!match) {
      // A misnamed file would otherwise be skipped silently, which is how a
      // migration gets "applied" in review but never in production.
      throw new Error(
        `Migration filename "${filename}" is invalid. Expected NNNN_snake_case_name.sql, ` +
          `e.g. 0003_add_payout_limits.sql.`,
      );
    }
    const sql = readFileSync(path.join(directory, filename), "utf8");
    return {
      version: Number(match[1]),
      name: match[2],
      filename,
      sql,
      checksum: checksumOf(sql),
    } satisfies MigrationFile;
  });

  files.sort((a, b) => a.version - b.version);

  const seen = new Map<number, string>();
  for (const file of files) {
    const existing = seen.get(file.version);
    if (existing) {
      throw new Error(
        `Duplicate migration version ${file.version}: "${existing}" and "${file.filename}". ` +
          `Two migrations sharing a version would apply in an undefined order.`,
      );
    }
    seen.set(file.version, file.filename);
  }

  return files;
}
