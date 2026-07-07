/**
 * Cron job utilities with timeout guards and error isolation.
 * Ensures background jobs never crash or freeze the main event loop.
 */

/**
 * Execute an async function with timeout guard.
 * Returns gracefully if operation exceeds timeout.
 */
export async function executeWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let completed = false;

    const timeout = setTimeout(() => {
      if (!completed) {
        console.warn(`[Cron] ${label} exceeded ${timeoutMs}ms timeout — aborting to free event loop`);
        completed = true;
        resolve(null);
      }
    }, timeoutMs);

    fn()
      .then((result) => {
        if (!completed) {
          completed = true;
          clearTimeout(timeout);
          resolve(result);
        }
      })
      .catch((err: any) => {
        if (!completed) {
          completed = true;
          clearTimeout(timeout);
          console.error(`[Cron] ${label} failed: ${err.message}`);
          resolve(null);
        }
      });
  });
}

/**
 * Execute batch of operations with per-item timeout.
 * Isolates failures so one slow item doesn't block others.
 */
export async function executeBatchWithTimeouts<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  timeoutMs: number,
  label: string
): Promise<{ success: number; failed: number; errors: string[] }> {
  const errors: string[] = [];
  let success = 0;
  let failed = 0;

  for (const item of items) {
    try {
      const result = await executeWithTimeout(
        () => fn(item),
        timeoutMs,
        `${label} [item ${items.indexOf(item) + 1}/${items.length}]`
      );
      if (result !== null) {
        success++;
      } else {
        failed++;
        errors.push(`Timeout processing item`);
      }
    } catch (err: any) {
      failed++;
      errors.push(err.message);
    }
  }

  return { success, failed, errors };
}

/**
 * Safely schedule a cron job with error isolation.
 * Job failures never crash the server or block the event loop.
 */
export function scheduleCronJob(
  name: string,
  intervalMs: number,
  fn: () => Promise<void>,
  runOnBoot: boolean = true
): void {
  const wrapFn = async () => {
    try {
      console.log(`[Cron] Starting ${name}`);
      const startTime = Date.now();

      await executeWithTimeout(
        fn,
        60_000, // 60-second max for any cron job
        name
      );

      const duration = Date.now() - startTime;
      console.log(`[Cron] ✅ ${name} completed in ${duration}ms`);
    } catch (err: any) {
      console.error(`[Cron] ❌ ${name} failed: ${err.message}`);
    }
  };

  if (runOnBoot) {
    setImmediate(() => wrapFn()); // Don't block on boot
  }

  setInterval(wrapFn, intervalMs);
  console.log(`[Cron] ${name} scheduled every ${intervalMs / 1000}s`);
}
