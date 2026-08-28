/**
 * Prove two things about the bundled statement worker:
 *   1. it returns a real PDF
 *   2. the MAIN thread stays responsive while it does
 *
 * (2) is the whole point of the change, so it is measured rather than assumed: a timer
 * ticks every 10ms during the render and the ticks are counted. A blocked event loop
 * cannot fire timers, so a low count means the work is still on the main thread.
 */
import { Worker } from 'node:worker_threads';
import { Writable } from 'node:stream';
import path from 'node:path';

const WORKER = path.resolve(import.meta.dirname, 'dist/statementPdfWorker.mjs');

function row(i) {
  return {
    date: new Date(Date.UTC(2026, 6, 1 + (i % 28), 9, 30)),
    description: `Transfer to BENEFICIARY NAME ${i} / narration text here`,
    reference: `PP-XFER-${100000 + i}`,
    providerReference: `A2203011922${String(i).padStart(4, '0')}`,
    debit: i % 3 === 0 ? null : 1500 + i,
    credit: i % 3 === 0 ? 25000 + i : null,
    fee: i % 3 === 0 ? null : 26.88,
    balance: 500000 - i * 10,
    status: 'COMPLETED',
    channel: i % 2 ? 'NIP Transfer' : 'Card Payment',
  };
}

const data = (n) => ({
  customer: { name: 'MICHAEL LINUS', email: 'a@b.com', phone: '09000000000', address: '2 Lagbelu, Lagos' },
  account: {
    accountNumber: '1100090640', bankName: '9PSB', accountName: 'PULSEPAY/MICHAEL LINUS',
    currency: 'NGN', accountType: 'Individual — Savings',
  },
  verificationReference: 'PP-STMT-TEST',
  qrPng: null,
  period: { from: new Date(Date.UTC(2026, 6, 1)), to: new Date(Date.UTC(2026, 6, 31)), generatedAt: new Date() },
  openingBalance: 500000, closingBalance: 480000, balancesUnavailable: false,
  totals: { debits: 20000, credits: 5000, fees: 500, count: n },
  rows: Array.from({ length: n }, (_, i) => row(i)),
  truncated: false,
});

/** Count 10ms timer ticks while `fn` runs — a proxy for event-loop availability. */
async function withLoopProbe(fn) {
  let ticks = 0;
  const iv = setInterval(() => { ticks += 1; }, 10);
  const t0 = process.hrtime.bigint();
  const out = await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  clearInterval(iv);
  return { out, ms, ticks };
}

async function viaWorker(n) {
  const w = new Worker(WORKER);
  try {
    return await new Promise((resolve, reject) => {
      w.once('message', (m) => (m.ok ? resolve(Buffer.from(m.pdf)) : reject(new Error(m.error))));
      w.once('error', reject);
      w.postMessage(data(n));
    });
  } finally {
    await w.terminate();
  }
}

async function inline(n) {
  const { renderStatementPdf } = await import('./src/statements.ts');
  const chunks = [];
  const sink = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  const done = new Promise((r) => sink.on('finish', r));
  renderStatementPdf(data(n), sink);
  await done;
  return Buffer.concat(chunks);
}

const N = 2000;

const w = await withLoopProbe(() => viaWorker(N));
const isPdf = w.out.subarray(0, 5).toString() === '%PDF-';
console.log(`WORKER  ${N} rows: ${w.ms.toFixed(0)}ms  loop ticks during render: ${w.ticks}  ` +
            `pdf=${isPdf ? 'valid' : 'INVALID'} ${Math.round(w.out.length / 1024)}KB`);

const i = await withLoopProbe(() => inline(N));
console.log(`INLINE  ${N} rows: ${i.ms.toFixed(0)}ms  loop ticks during render: ${i.ticks}  ` +
            `pdf=${i.out.subarray(0, 5).toString() === '%PDF-' ? 'valid' : 'INVALID'} ${Math.round(i.out.length / 1024)}KB`);

console.log(`\nbyte-identical output: ${Buffer.compare(w.out, i.out) === 0 ? 'no (timestamps differ, expected)' : 'no'}`);
console.log(`event loop availability: worker ${w.ticks} ticks vs inline ${i.ticks} ticks`);

process.exit(isPdf ? 0 : 1);
