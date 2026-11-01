/**
 * Render a statement PDF without blocking the event loop.
 *
 * `renderStatementPdf` is synchronous and blocks for about 2.4s at the 2,000-row cap,
 * which can delay 9PSB credit webhooks (9PSB retries five times, then stops).
 * If the worker cannot start, this renders inline instead of failing, and logs once.
 */

import { Writable } from "node:stream";
import { renderStatementPdf } from "./statements";
import type { StatementData } from "./statements";

/** How long to wait for a worker before giving up and rendering inline. */
const WORKER_TIMEOUT_MS = 30_000;

/** Logged once per process, so a broken worker is reported without flooding. */
let fallbackReported = false;

function reportFallback(reason: string): void {
  if (fallbackReported) return;
  fallbackReported = true;
  console.warn(
    `[StatementPdf] Falling back to INLINE rendering (${reason}). Statements will be ` +
      `generated on the main thread, blocking the event loop for up to ~2.4s each. The ` +
      `server still works; it will stutter under concurrent statement downloads.`,
  );
}

/** Render on the main thread. Used when the worker path fails. */
function renderInline(data: StatementData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc: unknown, cb: () => void) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    sink.on("finish", () => resolve(Buffer.concat(chunks)));
    sink.on("error", reject);
    try {
      renderStatementPdf(data, sink);
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Where the bundled worker lives, or null when it cannot be located.
 *
 * Only the dist build has a sibling statementPdfWorker.mjs. Resolve it relative to this
 * module, not process.cwd(), because the working directory differs between environments.
 */
function workerUrl(): URL | null {
  try {
    const here = new URL(import.meta.url);
    // Under tsx this module is a .ts file, and a Worker cannot load TypeScript source.
    if (!here.pathname.endsWith(".mjs")) return null;
    return new URL("./statementPdfWorker.mjs", here);
  } catch {
    return null;
  }
}

/**
 * Render `data` to a PDF buffer, off the main thread when possible.
 *
 * Always resolves with a PDF or rejects with a genuine rendering error. It never
 * rejects merely because the worker was unavailable.
 */
export async function renderStatementPdfToBuffer(data: StatementData): Promise<Buffer> {
  /*
   * The worker is an optimisation, and an optimisation failing must never be visible to a customer.
   * Every worker failure, including an async `error` event from a module that fails to
   * load, falls back to inline. Only an inline render error reaches the customer.
   * A genuine render error is simply retried inline and fails the same way.
   */
  try {
    return await renderViaWorker(data);
  } catch (err: any) {
    reportFallback(`worker path failed: ${err?.message ?? err}`);
    return renderInline(data);
  }
}

/** The worker attempt. Throws on any problem; the caller always has inline to fall to. */
async function renderViaWorker(data: StatementData): Promise<Buffer> {
  const url = workerUrl();
  if (!url) throw new Error("no bundled worker for this runtime");

  const { Worker } = await import("node:worker_threads");

  const worker = new Worker(url);

  try {
    return await new Promise<Buffer>((resolve, reject) => {
      /*
       * Stops a wedged worker holding the request open. 30s is far above the 2.4s
       * worst case, so hitting it means the worker is stuck.
       */
      const timer = setTimeout(() => {
        reject(new Error("Statement rendering timed out in the worker thread."));
      }, WORKER_TIMEOUT_MS);

      worker.once("message", (msg: { ok: boolean; pdf?: Buffer; error?: string }) => {
        clearTimeout(timer);
        if (msg?.ok && msg.pdf) resolve(Buffer.from(msg.pdf));
        else reject(new Error(msg?.error ?? "Statement rendering failed in the worker."));
      });

      worker.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      worker.once("exit", (code) => {
        clearTimeout(timer);
        // A no-op if `message` or `error` already settled the promise.
        if (code !== 0) reject(new Error(`Statement worker exited with code ${code}.`));
      });

      worker.postMessage(data);
    });
  } finally {
    /*
     * One worker per statement. A pool would save only ~30ms of startup, and
     * terminating unconditionally means a failed render cannot leak a thread.
     */
    void worker.terminate();
  }
}
