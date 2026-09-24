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
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc: unknown, cb: () => void) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });

    sink.on("finish", () => {
      const pdf = Buffer.concat(chunks);
      port.postMessage({ ok: true, pdf }, [pdf.buffer as ArrayBuffer]);
    });
    sink.on("error", (err: Error) => {
      port.postMessage({ ok: false, error: err.message });
    });

    renderStatementPdf(data, sink);
  } catch (err: any) {
    port.postMessage({ ok: false, error: err?.message ?? String(err) });
  }
});
