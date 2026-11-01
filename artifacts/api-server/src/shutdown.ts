import { beginDraining, httpServer } from "./app";
import { cronPassesRunningHere, stopSchedulingJobs } from "./cron-utils";
import { pool } from "./db";
import { logger } from "./lib/logger";

/*
 * Graceful shutdown. ECS sends SIGTERM, then SIGKILL after the stop timeout (40s in
 * infra/lib/environment-stack.ts). Exiting at once would cut a transfer between its debit and the
 * provider call, or a cron pass mid-batch. On a signal: report 503 on /api/health, stop new cron
 * passes, stop accepting connections, wait for in-flight work up to the grace period, close the pool.
 * SHUTDOWN_GRACE_MS must stay below the stop timeout.
 */
const SHUTDOWN_GRACE_MS = Number(process.env.SHUTDOWN_GRACE_MS ?? 25_000);
const POLL_MS = 250;
/** Bounded so a client that is never released (held advisory lock, stuck query) cannot stall exit. */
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

  // Idle keep-alive sockets from the load balancer are closed repeatedly, as each request finishes,
  // or close() waits for the balancer's own idle timeout.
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
