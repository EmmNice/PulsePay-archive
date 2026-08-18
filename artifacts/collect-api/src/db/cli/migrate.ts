/**
 * Apply pending migrations.
 *
 *   pnpm --filter @workspace/collect-api run db:migrate
 *
 * Uses COLLECT_MIGRATION_DATABASE_URL, which needs schema-owner rights. The
 * runtime connection must NOT be used: it authenticates as a restricted role
 * precisely so that row-level security applies to it.
 */
import { Client } from "pg";
import { appEnvironment, migrationDatabaseUrl } from "../../config/env.js";
import { pgDriver } from "../migrations/driver.js";
import { migrate } from "../migrations/runner.js";

async function main(): Promise<void> {
  const appEnv = appEnvironment();
  const client = new Client({ connectionString: migrationDatabaseUrl(appEnv) });
  await client.connect();

  try {
    const result = await migrate(pgDriver(client), {
      appliedBy: `cli:${appEnv}`,
      onApply: (file) => console.log(`  applying ${file.filename}`),
    });

    if (result.applied.length === 0) {
      console.log(`Nothing to apply. ${result.alreadyApplied.length} migration(s) already applied.`);
    } else {
      console.log(
        `Applied ${result.applied.length} migration(s): ` +
          result.applied.map((f) => f.version).join(", "),
      );
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  if (error instanceof Error && error.cause) console.error("Caused by:", error.cause);
  process.exitCode = 1;
});
