/**
 * The standalone card-funding identity migration CLI: `prepare` before the new image starts,
 * `finalize` after every old instance has drained. See docs/releasing.md §4.
 *
 * ## This process MUST terminate, and it did not
 *
 * Railway runs `prepare` as `preDeployCommand`, and a pre-deploy step is a GATE: Railway waits for
 * the container to exit before it starts the new image. This file used to call `run()` and fall off
 * the end, which looks correct — the work completes, the last line is logged, nothing throws — and
 * then the process never exited. The deployment sat in BUILDING indefinitely with `prepare/index
 * phase complete` as its final log line, and the new image was never started. Nothing recovered it,
 * because nothing was failing.
 *
 * The cause is `db.ts`: importing it constructs the shared pool, and that pool is configured
 * `min: 2` with `keepAlive: true` — it deliberately holds two live sockets open so a request after
 * an idle spell does not pay for a fresh TLS handshake. Two live handles mean Node's event loop
 * never empties, so `beforeExit` never fires and the process stays up forever. A long-lived server
 * wants exactly that. A CLI that has finished its work must not have it.
 *
 * So the pool is closed explicitly, and the exit code is set rather than passed to `process.exit()`,
 * so buffered stdout is not truncated on the way out — the migration's own log lines are the record
 * of what it did to the database.
 *
 * The watchdog is `unref`'d, which is the whole trick: an unreferenced timer cannot by itself keep
 * the process alive, so it never delays a clean exit, but it DOES fire if something else is still
 * holding the loop open. A pre-deploy gate that hangs blocks every future deploy of this service,
 * which is worse than a forced exit after the work is already committed.
 */
import { pool } from "./db.js";
import {
  finalizeCardTransactionIdentityDeployment,
  runCardTransactionIdentityDeploymentMigration,
} from "./cardTransactionIdentityMigration.js";

/** How long to wait for a clean shutdown before forcing one. */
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
    /*
     * Release the pool's keepalive sockets. Without this the process outlives its own work and
     * Railway's pre-deploy gate never opens. Never let a close failure change the exit code: the
     * schema work is already committed at this point, and reporting failure would make Railway
     * abandon a deployment whose migration actually succeeded.
     */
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
