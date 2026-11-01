/**
 * Render a statement to PDF so it can be converted to an image and checked by eye. Layout defects
 * such as split headers or wrong row labels do not show up in tests.
 *
 *   pnpm --filter @workspace/api-server run preview:statement
 *   pdftoppm -png -r 110 artifacts/api-server/statement-preview.pdf /tmp/page
 *
 * The data is fake but mirrors a real statement; no database is read.
 */
process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:5432/unused';

const { renderStatementPdf } = await import('./src/statements.ts');
const { Writable } = await import('node:stream');
const { writeFileSync } = await import('node:fs');
const { join, dirname } = await import('node:path');
const { fileURLToPath } = await import('node:url');

const REFERENCE = 'T9YA-M9YU-DF8F-J5ZB';

/*
 * The real QR, generated as the issuing path does, so the preview does not show the fallback
 * placeholder.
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
