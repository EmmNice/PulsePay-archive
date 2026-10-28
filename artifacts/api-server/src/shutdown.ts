import { beginDraining, httpServer } from "./app";
import { cronPassesRunningHere, stopSchedulingJobs } from "./cron-utils";
import { pool } from "./db";
import { logger } from "./lib/logger";

/*
 * ── Graceful shutdown ─────────────────────────────────────────────────────────
 *
 * Railway sends SIGTERM to the old deployment when a new one goes live, then SIGKILL
 * after the service's draining period (`drainingSeconds` in railway.toml). Without a
 * handler Node exits on SIGTERM immediately, which drops in-flight requests — including a
 * transfer between its debit and the provider call, or between the provider's answer and
 * the status write — and cuts running cron passes mid-batch.
 *
 * On a signal this:
 *   1. reports 503 on /api/health so nothing new is routed here;
 *   2. stops cron jobs from starting new passes;
 *   3. stops accepting connections and closes idle keep-alive sockets, letting in-flight
 *      requests finish;
 *   4. waits for running cron passes, up to the grace period;
 *   5. closes the database pool and exits 0.
 *
 * SHUTDOWN_GRACE_MS must stay below `drainingSeconds`, or SIGKILL lands first and the
 * work this exists to protect is cut anyway.
 */
const SHUTDOWN_GRACE_MS = Number(process.env.SHUTDOWN_GRACE_MS ?? 25_000);
const POLL_MS = 250;
/** Bounded: a client that is never released (a held advisory lock, a stuck query) must not stall exit. */
const POOL_END_TIMEOUT_MS = 3_000;

let shuttingDown = false;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const startedAt = Date.now();
  const deadline = startedAt + SHUTDOWN_GRACE_MS;
  logger.info({ signal, graceMs: SHUTDOWN_GRACE_MS }, "Shutdown requested — draining");

  // Last resort: if anything below hangs, exit before the platform's SIGKILL.
  const hardStop = setTimeout(() => {
    logger.error(
      { cronPassesRunning: cronPassesRunningHere() },
      "Shutdown grace period elapsed — exiting with work still in flight",
    );
    process.exit(1);
  }, SHUTDOWN_GRACE_MS + POOL_END_TIMEOUT_MS + 2_000);
  hardStop.unref();

  beginDraining();
  stopSchedulingJobs();

  let httpClosed = false;
  httpServer.close((err) => {
    if (err) logger.warn({ err }, "httpServer.close reported an error");
    httpClosed = true;
  });

  // A load balancer holds keep-alive sockets open. Each becomes idle once its in-flight request
  // finishes, so idle sockets are closed repeatedly rather than once, or close() waits for the
  // balancer's own idle timeout.
  while ((!httpClosed || cronPassesRunningHere() > 0) && Date.now() < deadline) {
    httpServer.closeIdleConnections();
    await sleep(POLL_MS);
  }
  const httpDrainedMs = Date.now() - startedAt;

  // Anything still open past the deadline is cut now rather than by SIGKILL.
  httpServer.closeAllConnections();

  const poolClosed = await Promise.race([
    pool.end().then(
      () => true,
      (err) => {
        logger.warn({ err }, "pool.end failed during shutdown");
        return false;
      },
    ),
    sleep(POOL_END_TIMEOUT_MS).then(() => false),
  ]);

  logger.info(
    { httpClosed, httpDrainedMs, poolClosed, cronPassesRunning: cronPassesRunningHere() },
    "Shutdown complete",
  );
  process.exit(0);
}

export function installGracefulShutdown(): void {
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}
