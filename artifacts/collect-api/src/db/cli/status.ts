/**
 * Report which migrations are applied and which are pending.
 *
 *   pnpm --filter @workspace/collect-api run db:status
 *
 * Answering "is the schema actually up to date?" without guessing is the point:
 * a cancelled or failed deploy otherwise leaves that question open.
 */
import { Client } from "pg";
import { appEnvironment, migrationDatabaseUrl } from "../../config/env.js";
import { pgDriver } from "../migrations/driver.js";
import { migrationStatus } from "../migrations/runner.js";

async function main(): Promise<void> {
  const appEnv = appEnvironment();
  const client = new Client({ connectionString: migrationDatabaseUrl(appEnv) });
  await client.connect();

  try {
    const status = await migrationStatus(pgDriver(client));
    console.log(`environment      ${appEnv}`);
    console.log(`current version  ${status.currentVersion ?? "none"}`);
    console.log("");

    if (status.applied.length > 0) {
      console.log("applied:");
      for (const row of status.applied) {
        const when = new Date(row.applied_at).toISOString();
        console.log(`  ${String(row.version).padStart(4, "0")}  ${row.name.padEnd(28)} ${when}`);
      }
      console.log("");
    }

    if (status.pending.length === 0) {
      console.log("pending: none");
    } else {
      console.log("pending:");
      for (const file of status.pending) console.log(`  ${file.filename}`);
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
