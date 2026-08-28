/**
 * Render a statement to PDF so it can be converted to an image and LOOKED AT.
 *
 * Every layout defect fixed on this document was found this way and none of them were
 * findable by reading the code: "Transfer to user" on every row, a "REFEREN / CE" header
 * split across two lines, an amber warning badge on perfectly normal transactions, and a
 * page that appeared to have stopped printing halfway down. A test can assert that a
 * valid PDF came out. It cannot tell you the document is unreadable.
 *
 *   pnpm --filter @workspace/api-server run preview:statement
 *   pdftoppm -png -r 110 artifacts/api-server/statement-preview.pdf /tmp/page
 *
 * The data mirrors the owner's real statement, so what comes out is comparable with the
 * photograph they sent. It is deliberately fake — no database is read.
 */
process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:5432/unused';

const { renderStatementPdf } = await import('./src/statements.ts');
const { Writable } = await import('node:stream');
const { writeFileSync } = await import('node:fs');
const { join, dirname } = await import('node:path');
const { fileURLToPath } = await import('node:url');

const REFERENCE = 'T9YA-M9YU-DF8F-J5ZB';

/*
 * The real QR, generated exactly as the issuing path generates it. Passing null here
 * previewed the fallback placeholder instead — so the preview was showing a state
 * customers almost never see, and hiding the one they always do.
 */
const QRCode = (await import('qrcode')).default;
const qrPng = await QRCode.toBuffer(`https://pulsepay.com.ng/verify-statement/${REFERENCE}`, {
  type: 'png',
  errorCorrectionLevel: 'M',
  margin: 1,
  width: 256,
  color: { dark: '#111827FF', light: '#FFFFFFFF' },
});

const data = {
  customer: {
    name: 'Fan Base',
    email: 'monigrantour@gmail.com',
    phone: '+2347076115021',
    address: null,
  },
  account: {
    accountNumber: '1100090640',
    bankName: '9PSB',
    accountName: 'PULSEPAY/FAN BASE',
    currency: 'NGN',
    accountType: 'Individual — Savings',
  },
  verificationReference: REFERENCE,
  qrPng,
  period: {
    from: new Date(Date.UTC(2026, 6, 30)),
    to: new Date(Date.UTC(2026, 7, 28)),
    generatedAt: new Date(Date.UTC(2026, 7, 28, 18, 23, 23)),
  },
  openingBalance: 0,
  closingBalance: 19000,
  balancesUnavailable: false,
  totals: { debits: 1000, credits: 20000, fees: 0, count: 2 },
  rows: [
    {
      date: new Date(Date.UTC(2026, 7, 15, 16, 57)),
      description: 'Refund of failed bank transfer',
      reference: '9CS0970A',
      providerReference: null,
      debit: null,
      credit: 20000,
      fee: null,
      balance: 20000,
      status: 'Successful',
      channel: 'Wallet',
    },
    {
      date: new Date(Date.UTC(2026, 7, 15, 17, 0)),
      description: 'Transfer to ADAEZE OKONKWO',
      reference: '5125SC6B',
      providerReference: null,
      debit: 1000,
      credit: null,
      fee: null,
      balance: 19000,
      status: 'Successful',
      channel: 'PulsePay',
    },
  ],
  truncated: false,
};

const chunks = [];
const sink = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
const done = new Promise((r) => sink.on('finish', r));
renderStatementPdf(data, sink);
await done;
// Beside the script, not beside whatever directory pnpm happened to run from.
const out = join(dirname(fileURLToPath(import.meta.url)), 'statement-preview.pdf');
const pdf = Buffer.concat(chunks);
writeFileSync(out, pdf);
console.log(`wrote ${out} (${pdf.length} bytes)`);
process.exit(0);
