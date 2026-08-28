/**
 * Worker thread entry point: turn StatementData into a PDF buffer.
 *
 * ## Why this file exists
 *
 * `renderStatementPdf` is fully synchronous. Measured against the real renderer at the
 * row cap:
 *
 *   rows=  50   event loop blocked   251ms
 *   rows= 250   event loop blocked   452ms
 *   rows=1000   event loop blocked 1,275ms
 *   rows=2000   event loop blocked 2,442ms
 *
 * Node is single-threaded, so those are milliseconds in which this process does nothing
 * else at all. Not "the statement is slow" — *everything* is stopped: a transfer waiting
 * on a PIN check, a balance read, and inbound 9PSB webhooks. 9PSB retry a webhook five
 * times and then give up, so a credit arriving during a 2.4-second freeze is a customer's
 * money delayed by a report nobody else asked for. Two concurrent statement downloads
 * are five seconds.
 *
 * A worker thread has its own event loop, so the blocking happens somewhere that blocking
 * is harmless.
 *
 * ## Why a worker and not a queue
 *
 * A job queue is the textbook answer and the wrong size of change here. It needs a
 * store for the artefact, a polling or notification path, a new UI state ("your
 * statement is being prepared"), and an expiry policy for generated documents — and it
 * turns an interaction that currently works into one with a waiting room. The problem
 * measured above is CPU on the wrong thread, not duration; the customer waiting 2.4
 * seconds for their own statement is fine. Everyone ELSE waiting is not.
 *
 * ## Why it stays a separate entry point
 *
 * `build.mjs` bundles this alongside `index.ts`, exactly as it already does for
 * `migrate_kyc_docs_to_s3.ts`. It must not be imported by the server bundle: a worker
 * entry that is also reachable in-process is one accidental import away from doing this
 * work back on the main thread, which is the thing being fixed.
 */

import { parentPort } from "node:worker_threads";
import { Writable } from "node:stream";
import { renderStatementPdf } from "./statements";
import type { StatementData } from "./statements";

if (!parentPort) {
  throw new Error("statementPdfWorker must be run as a worker thread, not as a script.");
}

const port = parentPort;

port.on("message", (data: StatementData) => {
  try {
    /*
     * Dates and Buffers survive `postMessage` because it uses the structured clone
     * algorithm rather than JSON — which matters, since `period.from`, `period.to`,
     * `period.generatedAt` and every `row.date` are Dates, and `qrPng` is a Buffer.
     * JSON would have turned the dates into strings and the renderer formats them with
     * date methods, so this would have failed at the first `shortDate()` call.
     */
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc: unknown, cb: () => void) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });

    sink.on("finish", () => {
      const pdf = Buffer.concat(chunks);
      // Transferred, not copied: the buffer is handed over and this thread loses
      // access, which avoids duplicating up to ~340KB per statement.
      port.postMessage({ ok: true, pdf }, [pdf.buffer as ArrayBuffer]);
    });
    sink.on("error", (err: Error) => {
      port.postMessage({ ok: false, error: err.message });
    });

    renderStatementPdf(data, sink);
  } catch (err: any) {
    /*
     * Reported back rather than thrown. An uncaught throw here surfaces as an `error`
     * event on the Worker with no correlation to the request that caused it, and the
     * caller would time out instead of learning what went wrong.
     */
    port.postMessage({ ok: false, error: err?.message ?? String(err) });
  }
});
