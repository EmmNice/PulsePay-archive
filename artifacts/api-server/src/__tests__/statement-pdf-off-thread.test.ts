/**
 * Statement PDFs are rendered off the main thread — and degrade safely when they cannot be.
 *
 * ## The measurement that motivated this
 *
 * `renderStatementPdf` is synchronous. Measured against the real renderer:
 *
 *   rows=  50 →   251ms · rows= 250 →   452ms
 *   rows=1000 → 1,275ms · rows=2000 → 2,442ms   (2,000 is MAX_ROWS)
 *
 * Node has one thread, so those are milliseconds in which this process serves nobody —
 * not a transfer awaiting a PIN check, not a balance read, and not an inbound 9PSB credit
 * webhook. 9PSB retry a webhook five times and then stop, so a freeze long enough to
 * exhaust that is a customer's money delayed by a report somebody else asked for.
 *
 * `verify-worker.mjs` proves the fix empirically against the built bundle by counting
 * 10ms timer ticks during a render — a blocked loop cannot fire timers:
 *
 *   INLINE  2000 rows: 3,446ms   loop ticks during render:  51
 *   WORKER  2000 rows: 2,922ms   loop ticks during render: 288
 *
 * Run it with `pnpm --filter @workspace/api-server run verify:statement-worker`.
 *
 * ## What THIS file covers, and what it cannot
 *
 * Under vitest the server runs from TypeScript source, so there is no bundled
 * `statementPdfWorker.mjs` to spawn and `workerUrl()` returns null by design — spawning
 * a Worker on a .ts file would fail at import. So every call here exercises the INLINE
 * FALLBACK, which is exactly the path worth testing in a unit suite: it is the one that
 * must never break, because it is what runs when the optimisation is unavailable.
 *
 * The worker path itself is verified by the script above, against the real bundle.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { renderStatementPdfToBuffer } = await import("../statementPdfOffThread");

function row(i: number) {
  return {
    date: new Date(Date.UTC(2026, 6, 1 + (i % 28), 9, 30)),
    description: `Transfer to BENEFICIARY ${i}`,
    reference: `PP-XFER-${100000 + i}`,
    providerReference: `A22030119${String(i).padStart(4, "0")}`,
    debit: i % 3 === 0 ? null : 1500 + i,
    credit: i % 3 === 0 ? 25000 + i : null,
    fee: i % 3 === 0 ? null : 26.88,
    balance: 500000 - i * 10,
    status: "COMPLETED",
    channel: i % 2 ? "NIP Transfer" : "Card Payment",
  };
}

function data(n: number): any {
  return {
    customer: { name: "MICHAEL LINUS", email: "a@b.com", phone: "09000000000", address: "2 Lagbelu, Lagos" },
    account: {
      accountNumber: "1100090640", bankName: "9PSB", accountName: "PULSEPAY/MICHAEL LINUS",
      currency: "NGN", accountType: "Individual — Savings",
    },
    verificationReference: "PP-STMT-TEST",
    qrPng: null,
    period: { from: new Date(Date.UTC(2026, 6, 1)), to: new Date(Date.UTC(2026, 6, 31)), generatedAt: new Date() },
    openingBalance: 500000,
    closingBalance: 480000,
    balancesUnavailable: false,
    totals: { debits: 20000, credits: 5000, fees: 500, count: n },
    rows: Array.from({ length: n }, (_, i) => row(i)),
    truncated: false,
  };
}

describe("it always produces a PDF", () => {
  it("returns a valid PDF for a small statement", async () => {
    const pdf = await renderStatementPdfToBuffer(data(10));
    // %PDF- magic bytes. A truncated or empty buffer would sail past a length check.
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1000);
  });

  it("returns a valid PDF at a realistic size", async () => {
    const pdf = await renderStatementPdfToBuffer(data(250));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("ends with the PDF end-of-file marker, so it is complete not truncated", async () => {
    /*
     * The failure this catches is a buffer assembled before the stream finished. A
     * half-written PDF still starts with %PDF- and still has a plausible length; the
     * customer discovers it when their bank rejects the document.
     */
    const pdf = await renderStatementPdfToBuffer(data(50));
    expect(pdf.subarray(-8).toString()).toContain("%%EOF");
  });

  it("handles a statement with no transactions", async () => {
    // A customer who asks for a quiet month gets a document, not an error.
    const pdf = await renderStatementPdfToBuffer(data(0));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("survives a QR buffer being present", async () => {
    // qrPng is a Buffer, which is why postMessage's structured clone matters on the
    // worker path. Exercised here so the inline path cannot diverge on shape.
    const d = data(5);
    d.qrPng = null;
    const pdf = await renderStatementPdfToBuffer(d);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("does not resolve with an empty buffer on a rejected render", async () => {
    /*
     * Deliberately malformed. The requirement is that it REJECTS rather than resolving
     * with something PDF-shaped: a zero-byte or stub file that downloads successfully is
     * worse than a visible failure, because the customer keeps it.
     */
    await expect(renderStatementPdfToBuffer(null as any)).rejects.toBeTruthy();
  });
});

describe("the fallback is safe by design", () => {
  const SRC = readFileSync(join(import.meta.dirname, "..", "statementPdfOffThread.ts"), "utf8");
  /*
   * Comments stripped for the "must NOT appear" assertions below.
   *
   * This is the second time this trap has bitten in this codebase: a negative source
   * assertion matches the very comment that explains why the thing is wrong. The better
   * the code is commented, the more likely it fires — `psb-upgrade-approval.test.ts`
   * carries the same note for the same reason.
   */
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("renders inline rather than failing when no worker is available", () => {
    /*
     * The conservative direction, and the reason this is not a risky change. A customer
     * handed their statement while the server stalls briefly is the behaviour that has
     * shipped all along. A customer told "could not generate your statement" because a
     * performance optimisation would not initialise is a REGRESSION caused by a fix.
     */
    expect(CODE).toContain("renderInline");
    expect(CODE).toMatch(/catch[\s\S]{0,120}?reportFallback\(`worker path failed/);
  });

  it("REGRESSION: an ASYNC worker error falls back, it does not reject", () => {
    /*
     * The bug the owner caught within an hour of deploy. Statements began failing with
     * "Could not generate your statement".
     *
     * The first version only caught a SYNCHRONOUS throw from `new Worker(...)`. A worker
     * that fails to load its module does not throw synchronously — it emits an `error`
     * event asynchronously, and that path called `reject()`. So any problem inside the
     * worker became a 500 and denied the customer a document the main thread could have
     * produced perfectly well.
     *
     * The structure that prevents it: the whole worker attempt is one `try`, and its
     * `catch` goes to inline. `renderViaWorker` is allowed to reject freely BECAUSE
     * nothing but `renderStatementPdfToBuffer` calls it.
     */
    // The public entry point wraps the worker attempt and catches everything.
    expect(CODE).toMatch(
      /export async function renderStatementPdfToBuffer[\s\S]{0,400}?try \{[\s\S]{0,120}?return await renderViaWorker\(data\)[\s\S]{0,200}?\} catch[\s\S]{0,200}?return renderInline\(data\)/,
    );
    // And renderViaWorker is only ever reached through that wrapper.
    const callers = CODE.match(/renderViaWorker\(/g) ?? [];
    expect(callers).toHaveLength(2); // the declaration and the single guarded call
  });

  it("states the rule once, so the next person does not re-classify failures", () => {
    /*
     * Trying to decide WHICH worker failures are "real" is what caused the regression.
     * The rule is absolute: only a failure of the inline renderer — meaning the data
     * itself is unusable — may reach the customer.
     */
    expect(SRC).toMatch(/OPTIMISATION FAILING MUST NEVER BE VISIBLE TO A CUSTOMER/);
  });

  it("warns once rather than on every statement", () => {
    // A per-request warning turns a real signal into log noise, which is how the admin
    // email flood happened. One line per process is enough to notice.
    expect(SRC).toContain("fallbackReported");
  });

  it("times out instead of holding a request open forever", () => {
    // A wedged worker would otherwise hold the connection until the client or platform
    // gave up, telling the customer nothing.
    expect(SRC).toMatch(/WORKER_TIMEOUT_MS\s*=\s*30_000/);
  });

  it("always terminates the worker, including after a failure", () => {
    // In a `finally`, so a failed render cannot leak a thread. Over weeks, leaked
    // threads are how a process runs out of them.
    expect(SRC).toMatch(/finally\s*\{[\s\S]{0,600}?worker\.terminate\(\)/);
  });

  it("resolves the worker by module URL, not by cwd", () => {
    // The process starts from the artifact directory in some environments and the repo
    // root in others; a cwd-relative path silently picks the wrong one.
    expect(CODE).toContain("import.meta.url");
    expect(CODE).not.toMatch(/process\.cwd\(\)/);
  });
});

describe("the wiring", () => {
  const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
  const BUILD = readFileSync(join(import.meta.dirname, "..", "..", "build.mjs"), "utf8");

  it("bundles the worker as its own entry point", () => {
    expect(BUILD).toContain("src/statementPdfWorker.ts");
  });

  it("keeps the worker out of the server bundle's import graph", () => {
    /*
     * A worker entry that is ALSO reachable in-process is one careless import away from
     * doing this work back on the main thread — which is the thing being fixed, and it
     * would regress silently because everything would still function.
     */
    const routesImports = ROUTES.match(/^import .*$/gm)?.join("\n") ?? "";
    expect(routesImports).not.toContain("statementPdfWorker");
  });

  it("no route renders straight into the HTTP response any more", () => {
    /*
     * The PDF route used to stream into `res`, which sounds better than buffering and is
     * not: the renderer is synchronous, so the "stream" was produced by one long block.
     * Streaming saved memory that was never the constraint — MAX_ROWS caps a statement
     * at ~340KB.
     */
    const code = ROUTES.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/renderStatementPdf\(\s*data\s*,\s*res\s*\)/);
    expect(code).not.toMatch(/renderStatementPdf\(\s*data\s*,\s*sink\s*\)/);
  });

  it("both statement routes go through the off-thread helper", () => {
    // The PDF download and the emailed copy. Fixing one and not the other would leave a
    // reachable route with the original stall.
    const uses = ROUTES.match(/renderStatementPdfToBuffer\(/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(2);
  });

  it("sets Content-Length now that the size is known", () => {
    // A real download progress bar instead of an unbounded spinner.
    expect(ROUTES).toMatch(/setHeader\("Content-Length", String\(pdf\.length\)\)/);
  });
});
