import { pool } from "./db.js";
import {
  finalizeCardTransactionIdentityDeployment,
  runCardTransactionIdentityDeploymentMigration,
} from "./cardTransactionIdentityMigration.js";

const SHUTDOWN_WATCHDOG_MS = 15_000;

async function runPhase(): Promise<number> {
  const phase = process.argv[2];
  if (phase !== "prepare" && phase !== "finalize") {
    console.error("Usage: migrate_card_transaction_identity.mjs <prepare|finalize>");
    return 1;
  }

  const run =
    phase === "prepare"
      ? runCardTransactionIdentityDeploymentMigration
      : finalizeCardTransactionIdentityDeployment;

  try {
    await run();
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  }
}

runPhase()
  .then(async (code) => {
    try {
      await pool.end();
    } catch (error) {
      console.error(
        "[migrate_card_transaction_identity] could not close the pool cleanly:",
        error instanceof Error ? error.message : error,
      );
    }
    process.exitCode = code;

    const watchdog = setTimeout(() => {
      console.error(
        `[migrate_card_transaction_identity] still alive ${SHUTDOWN_WATCHDOG_MS}ms after ` +
          `finishing; forcing exit ${code} so the deploy gate is not blocked.`,
      );
      process.exit(code);
    }, SHUTDOWN_WATCHDOG_MS);
    watchdog.unref();
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
