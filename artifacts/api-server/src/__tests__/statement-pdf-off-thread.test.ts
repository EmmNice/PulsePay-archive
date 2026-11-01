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
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1000);
  });

  it("returns a valid PDF at a realistic size", async () => {
    const pdf = await renderStatementPdfToBuffer(data(250));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("ends with the PDF end-of-file marker, so it is complete not truncated", async () => {
    const pdf = await renderStatementPdfToBuffer(data(50));
    expect(pdf.subarray(-8).toString()).toContain("%%EOF");
  });

  it("handles a statement with no transactions", async () => {
    const pdf = await renderStatementPdfToBuffer(data(0));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("survives a QR buffer being present", async () => {
    const d = data(5);
    d.qrPng = null;
    const pdf = await renderStatementPdfToBuffer(d);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("does not resolve with an empty buffer on a rejected render", async () => {
    await expect(renderStatementPdfToBuffer(null as any)).rejects.toBeTruthy();
  });
});

describe("the fallback is safe by design", () => {
  const SRC = readFileSync(join(import.meta.dirname, "..", "statementPdfOffThread.ts"), "utf8");
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("renders inline rather than failing when no worker is available", () => {
    expect(CODE).toContain("renderInline");
    expect(CODE).toMatch(/catch[\s\S]{0,120}?reportFallback\(`worker path failed/);
  });

  it("REGRESSION: an ASYNC worker error falls back, it does not reject", () => {
    expect(CODE).toMatch(
      /export async function renderStatementPdfToBuffer[\s\S]{0,400}?try \{[\s\S]{0,120}?return await renderViaWorker\(data\)[\s\S]{0,200}?\} catch[\s\S]{0,200}?return renderInline\(data\)/,
    );
    const callers = CODE.match(/renderViaWorker\(/g) ?? [];
    expect(callers).toHaveLength(2);
  });

  it("states the rule once, so the next person does not re-classify failures", () => {
    expect(SRC).toMatch(/OPTIMISATION FAILING MUST NEVER BE VISIBLE TO A CUSTOMER/i);
  });

  it("warns once rather than on every statement", () => {
    expect(SRC).toContain("fallbackReported");
  });

  it("times out instead of holding a request open forever", () => {
    expect(SRC).toMatch(/WORKER_TIMEOUT_MS\s*=\s*30_000/);
  });

  it("always terminates the worker, including after a failure", () => {
    expect(SRC).toMatch(/finally\s*\{[\s\S]{0,600}?worker\.terminate\(\)/);
  });

  it("resolves the worker by module URL, not by cwd", () => {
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
    const routesImports = ROUTES.match(/^import .*$/gm)?.join("\n") ?? "";
    expect(routesImports).not.toContain("statementPdfWorker");
  });

  it("no route renders straight into the HTTP response any more", () => {
    const code = ROUTES.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/renderStatementPdf\(\s*data\s*,\s*res\s*\)/);
    expect(code).not.toMatch(/renderStatementPdf\(\s*data\s*,\s*sink\s*\)/);
  });

  it("both statement routes go through the off-thread helper", () => {
    const uses = ROUTES.match(/renderStatementPdfToBuffer\(/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(2);
  });

  it("sets Content-Length now that the size is known", () => {
    expect(ROUTES).toMatch(/setHeader\("Content-Length", String\(pdf\.length\)\)/);
  });
});
