import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pgliteDriver } from "./driver.js";
import { loadMigrationFiles } from "./files.js";
import { migrate, migrationStatus } from "./runner.js";

describe("migration file loading", () => {
  it("loads the real migrations in version order", () => {
    const files = loadMigrationFiles();
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files.map((f) => f.version)).toEqual([...files.map((f) => f.version)].sort((a, b) => a - b));
    expect(files[0]!.name).toBe("collect_schema");
    expect(files[1]!.name).toBe("collect_rls");
  });

  it("rejects a misnamed file rather than skipping it silently", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "collect-mig-"));
    writeFileSync(path.join(dir, "oops.sql"), "SELECT 1;");
    // A skipped migration is one that passes review and never reaches production.
    expect(() => loadMigrationFiles(dir)).toThrow(/invalid/i);
  });

  it("rejects two migrations sharing a version", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "collect-mig-"));
    writeFileSync(path.join(dir, "0001_one.sql"), "SELECT 1;");
    writeFileSync(path.join(dir, "0001_two.sql"), "SELECT 2;");
    expect(() => loadMigrationFiles(dir)).toThrow(/Duplicate migration version/);
  });
});

describe("migration runner", () => {
  let db: PGlite;

  beforeEach(() => {
    db = new PGlite();
  });

  afterEach(async () => {
    await db.close();
  });

  // Derived rather than hard-coded, so adding a migration does not require
  // editing these tests. A literal [1, 2] here would fail on every new
  // migration and teach whoever hits it to update the number without reading
  // what the test is actually asserting.
  const allVersions = () => loadMigrationFiles().map((f) => f.version);

  it("applies every migration to an empty database", async () => {
    const result = await migrate(pgliteDriver(db));
    expect(result.applied.map((f) => f.version)).toEqual(allVersions());

    const status = await migrationStatus(pgliteDriver(db));
    expect(status.currentVersion).toBe(Math.max(...allVersions()));
    expect(status.pending).toEqual([]);
  });

  it("is idempotent: a second run applies nothing", async () => {
    await migrate(pgliteDriver(db));
    const second = await migrate(pgliteDriver(db));
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(allVersions());
  });

  it("records name, checksum and applier", async () => {
    await migrate(pgliteDriver(db), { appliedBy: "unit-test" });
    const rows = await db.query<{
      version: number;
      name: string;
      checksum: string;
      applied_by: string;
    }>(`SELECT version, name, checksum, applied_by FROM collect.schema_migrations ORDER BY version`);
    expect(rows.rows).toHaveLength(allVersions().length);
    expect(rows.rows[0]!.applied_by).toBe("unit-test");
    expect(rows.rows[0]!.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses to run when an applied migration has been edited", async () => {
    await migrate(pgliteDriver(db));
    // Simulate someone amending a migration that has already run: the database
    // and the repository now disagree about what the schema is.
    await db.exec(
      `UPDATE collect.schema_migrations SET checksum = 'stale' WHERE version = 1`,
    );
    await expect(migrate(pgliteDriver(db))).rejects.toThrow(/has changed since it was applied/);
  });

  it("refuses to apply a migration numbered below one already applied", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "collect-mig-"));
    writeFileSync(
      path.join(dir, "0002_second.sql"),
      `CREATE SCHEMA IF NOT EXISTS collect;
       CREATE TABLE collect.second (id int);`,
    );
    await migrate(pgliteDriver(db), { directory: dir });

    // 0001 shows up afterwards — its author assumed a schema state that never
    // existed, so slotting it in quietly would be wrong.
    writeFileSync(
      path.join(dir, "0001_first.sql"),
      `CREATE TABLE collect.first (id int);`,
    );
    await expect(migrate(pgliteDriver(db), { directory: dir })).rejects.toThrow(
      /out of order/i,
    );
  });

  it("rolls a failed migration back and leaves the previous version intact", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "collect-mig-"));
    writeFileSync(
      path.join(dir, "0001_good.sql"),
      `CREATE SCHEMA IF NOT EXISTS collect;
       CREATE TABLE collect.good (id int);`,
    );
    writeFileSync(
      path.join(dir, "0002_bad.sql"),
      `CREATE TABLE collect.partial (id int);
       SELECT this_function_does_not_exist();`,
    );

    await expect(migrate(pgliteDriver(db), { directory: dir })).rejects.toThrow(
      /0002_bad\.sql failed and was rolled back/,
    );

    // 0001 survives; 0002 left nothing behind, not even the table it created
    // before failing.
    const status = await migrationStatus(pgliteDriver(db), { directory: dir });
    expect(status.currentVersion).toBe(1);

    const leftovers = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM information_schema.tables
        WHERE table_schema = 'collect' AND table_name = 'partial'`,
    );
    expect(leftovers.rows[0]!.count).toBe(0);
  });

  it("reports a missing file for an applied migration instead of carrying on", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "collect-mig-"));
    writeFileSync(
      path.join(dir, "0001_only.sql"),
      `CREATE SCHEMA IF NOT EXISTS collect; CREATE TABLE collect.only (id int);`,
    );
    await migrate(pgliteDriver(db), { directory: dir });

    const emptyDir = mkdtempSync(path.join(tmpdir(), "collect-mig-empty-"));
    await expect(migrate(pgliteDriver(db), { directory: emptyDir })).rejects.toThrow(
      /recorded as applied but its file is missing/,
    );
  });
});
