import type { MigrationDriver } from "./driver.js";
import { type MigrationFile, loadMigrationFiles } from "./files.js";

/**
 * Forward-only migration runner.
 *
 * WHY NOT `drizzle-kit push`
 *
 * Push diffs a declarative schema against the database and applies whatever it
 * thinks the difference is. That is fine for an application table; it is not
 * fine here. This schema depends on row-level security policies, `FORCE ROW
 * LEVEL SECURITY`, constraint triggers, partial indexes, functional indexes and
 * enum types — none of which push expresses reliably — and a financial schema
 * needs a reviewable, replayable, checksummed history rather than a diff
 * computed at deploy time.
 *
 * GUARANTEES
 *
 *   · Each migration runs inside its own transaction. A failure leaves the
 *     database at the last good version rather than half-migrated.
 *   · An advisory lock serialises concurrent runners, so two instances booting
 *     at once cannot both apply 0003.
 *   · Applying out of order is refused. If 0004 is already applied, a
 *     newly-appeared 0003 is an error, not something to quietly slot in — its
 *     author assumed a schema state that never existed.
 *   · Checksums of applied migrations are verified. Editing a migration that has
 *     already run means the database and the repository disagree about what the
 *     schema is, which is worth failing loudly over.
 */

/** Arbitrary constant; only has to be stable and unique to this application. */
const ADVISORY_LOCK_KEY = 4_190_720_251;

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  applied_at: Date;
}

export interface MigrationResult {
  readonly applied: readonly MigrationFile[];
  readonly alreadyApplied: readonly number[];
}

export interface MigrationStatus {
  readonly currentVersion: number | null;
  readonly applied: readonly AppliedMigration[];
  readonly pending: readonly MigrationFile[];
}

export interface RunnerOptions {
  readonly directory?: string;
  readonly appliedBy?: string;
  /** Called once per migration, for CLI progress output. */
  readonly onApply?: (file: MigrationFile) => void;
}

/**
 * The bookkeeping table.
 *
 * Lives in the `collect` schema alongside what it describes, so dropping the
 * schema in a test teardown takes its history with it and cannot leave a stale
 * record claiming migrations are applied to a database that no longer has them.
 */
async function ensureBookkeeping(driver: MigrationDriver): Promise<void> {
  await driver.exec(`
    CREATE SCHEMA IF NOT EXISTS collect;
    CREATE TABLE IF NOT EXISTS collect.schema_migrations (
      version    integer PRIMARY KEY,
      name       text NOT NULL,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      applied_by text
    );
  `);
}

async function readApplied(driver: MigrationDriver): Promise<AppliedMigration[]> {
  return driver.query<AppliedMigration>(
    `SELECT version, name, checksum, applied_at
       FROM collect.schema_migrations
      ORDER BY version`,
  );
}

function assertChecksumsUnchanged(
  applied: readonly AppliedMigration[],
  files: readonly MigrationFile[],
): void {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const record of applied) {
    const file = byVersion.get(record.version);
    if (!file) {
      throw new Error(
        `Migration ${record.version} (${record.name}) is recorded as applied but its file ` +
          `is missing. The database and the repository disagree about the schema.`,
      );
    }
    if (file.checksum !== record.checksum) {
      throw new Error(
        `Migration ${record.version} (${file.filename}) has changed since it was applied.\n` +
          `  recorded: ${record.checksum}\n` +
          `  on disk:  ${file.checksum}\n` +
          `Applied migrations are immutable. Add a new migration instead.`,
      );
    }
  }
}

function assertNoOutOfOrderPending(
  applied: readonly AppliedMigration[],
  pending: readonly MigrationFile[],
): void {
  if (applied.length === 0 || pending.length === 0) return;
  const highestApplied = Math.max(...applied.map((a) => a.version));
  const stragglers = pending.filter((p) => p.version < highestApplied);
  if (stragglers.length > 0) {
    throw new Error(
      `Refusing to apply out of order. Version ${highestApplied} is already applied, but ` +
        `${stragglers.map((s) => s.filename).join(", ")} ` +
        `${stragglers.length === 1 ? "is" : "are"} still pending. ` +
        `Renumber above ${highestApplied} after reviewing whether the migration is still correct ` +
        `against the current schema.`,
    );
  }
}

export async function migrationStatus(
  driver: MigrationDriver,
  options: RunnerOptions = {},
): Promise<MigrationStatus> {
  await ensureBookkeeping(driver);
  const files = loadMigrationFiles(options.directory);
  const applied = await readApplied(driver);
  const appliedVersions = new Set(applied.map((a) => a.version));
  return {
    currentVersion: applied.length > 0 ? Math.max(...applied.map((a) => a.version)) : null,
    applied,
    pending: files.filter((f) => !appliedVersions.has(f.version)),
  };
}

export async function migrate(
  driver: MigrationDriver,
  options: RunnerOptions = {},
): Promise<MigrationResult> {
  await ensureBookkeeping(driver);

  // Serialise concurrent runners. Two application instances booting together
  // would otherwise both see 0003 as pending and both try to apply it.
  await driver.exec(`SELECT pg_advisory_lock(${ADVISORY_LOCK_KEY})`);
  try {
    const files = loadMigrationFiles(options.directory);
    const applied = await readApplied(driver);

    assertChecksumsUnchanged(applied, files);

    const appliedVersions = new Set(applied.map((a) => a.version));
    const pending = files.filter((f) => !appliedVersions.has(f.version));

    assertNoOutOfOrderPending(applied, pending);

    const done: MigrationFile[] = [];
    for (const file of pending) {
      options.onApply?.(file);
      // One transaction per migration: either the whole file applies or none of
      // it does, and the bookkeeping row is written in the same transaction so
      // it can never claim a migration that rolled back.
      await driver.exec("BEGIN");
      try {
        await driver.exec(file.sql);
        await driver.query(
          `INSERT INTO collect.schema_migrations (version, name, checksum, applied_by)
           VALUES ($1, $2, $3, $4)`,
          [file.version, file.name, file.checksum, options.appliedBy ?? null],
        );
        await driver.exec("COMMIT");
      } catch (error) {
        await driver.exec("ROLLBACK");
        throw new Error(
          `Migration ${file.filename} failed and was rolled back. ` +
            `The database remains at version ${done.at(-1)?.version ?? applied.at(-1)?.version ?? "none"}.`,
          { cause: error },
        );
      }
      done.push(file);
    }

    return { applied: done, alreadyApplied: [...appliedVersions].sort((a, b) => a - b) };
  } finally {
    await driver.exec(`SELECT pg_advisory_unlock(${ADVISORY_LOCK_KEY})`);
  }
}
