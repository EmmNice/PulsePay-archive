/**
 * Render a statement PDF without blocking the event loop.
 *
 * ## The measurement this exists for
 *
 * `renderStatementPdf` is synchronous. At the row cap it blocks for 2.4 seconds:
 *
 *   rows=  50 → 251ms · rows=250 → 452ms · rows=1000 → 1,275ms · rows=2000 → 2,442ms
 *
 * Node has one thread, so that is 2.4 seconds in which this process serves nobody:
 * not a transfer awaiting a PIN check, not a balance read, and not an inbound 9PSB
 * credit webhook. 9PSB retry five times and then stop, so a freeze long enough to
 * exhaust that is a customer's money delayed by somebody else's report.
 *
 * ## The fallback is the important design decision
 *
 * If the worker cannot be started for any reason — the bundle is missing it, the
 * platform forbids threads, memory is tight — this renders INLINE instead of failing.
 *
 * That is deliberate, and it is the conservative direction. A customer being handed
 * their statement while the server stalls for two seconds is the behaviour that has
 * shipped all along; a customer being told "could not generate your statement" because
 * an optimisation could not initialise would be a regression caused by a performance
 * fix. The fallback is logged loudly so it cannot become the silent normal.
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

/** Render on this thread. The original behaviour, kept as the safety net. */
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
 * The server runs from `dist/index.mjs` in production and from `src/*.ts` under tsx in
 * development and tests. Only the bundled build has a sibling `statementPdfWorker.mjs`,
 * so this resolves it relative to THIS module rather than to `process.cwd()` — the
 * process is started from the artifact directory in some environments and the repo root
 * in others, and a cwd-relative path silently picks the wrong one.
 */
function workerUrl(): URL | null {
  try {
    const here = new URL(import.meta.url);
    // Only the compiled bundle has a worker to point at. Under tsx this is a .ts file,
    // and spawning a Worker on TypeScript source would fail at import time.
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
  const url = workerUrl();
  if (!url) {
    reportFallback("no bundled worker for this runtime");
    return renderInline(data);
  }

  let Worker: typeof import("node:worker_threads").Worker;
  try {
    ({ Worker } = await import("node:worker_threads"));
  } catch {
    reportFallback("worker_threads unavailable");
    return renderInline(data);
  }

  let worker: import("node:worker_threads").Worker;
  try {
    worker = new Worker(url);
  } catch (err: any) {
    reportFallback(`worker failed to start: ${err?.message ?? err}`);
    return renderInline(data);
  }

  try {
    return await new Promise<Buffer>((resolve, reject) => {
      /*
       * A timeout, because a wedged worker would otherwise hold the request open until
       * the client or the platform gave up — and the customer would be told nothing.
       * 30s is far beyond the 2.4s worst case measured, so hitting it means something
       * is genuinely wrong rather than merely slow.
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
        // Only meaningful if neither `message` nor `error` fired first; once the promise
        // has settled these are no-ops.
        if (code !== 0) reject(new Error(`Statement worker exited with code ${code}.`));
      });

      worker.postMessage(data);
    });
  } finally {
    /*
     * One worker per statement, terminated afterwards.
     *
     * A pool would avoid ~30ms of startup per request, which is not worth the
     * complexity against a 2,442ms saving — and statements are an occasional action,
     * not a hot path. Terminating unconditionally means a failed render cannot leak a
     * thread, which over weeks is how a process runs out of them.
     */
    void worker.terminate();
  }
}
