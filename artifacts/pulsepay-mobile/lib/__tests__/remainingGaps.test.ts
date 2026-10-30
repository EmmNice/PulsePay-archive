/*
 * The remaining mobile gaps: PDF statement download, report attachments, vault payout parity,
 * PulsePay transfers over the bank rail, and no SSO. Each is pinned to the SERVER being the source
 * of every figure — the phone carries dates and files, never a calculation.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bytesToBase64, looksLikePdf } from '../base64';
import { filenameFromDisposition } from '../contentDisposition';
import {
  attachmentPath,
  attachmentProblem,
  formatFileSize,
  MAX_ATTACHMENTS_PER_REPORT,
} from '../supportAttachments';
import { classifyTransaction } from '../transactionsLogic';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8');
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('PDF statement download', () => {
  it('base64 matches the platform encoder for every length remainder', () => {
    for (const len of [0, 1, 2, 3, 4, 5, 255, 1000, 4099]) {
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + 11) & 255);
      expect(bytesToBase64(bytes), String(len)).toBe(Buffer.from(bytes).toString('base64'));
    }
  });

  it('only a real PDF is saved as one', () => {
    expect(looksLikePdf(new TextEncoder().encode('%PDF-1.7\n...'))).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode('<html>Bad gateway</html>'))).toBe(false);
  });

  it('keeps the server’s filename, safely', () => {
    expect(filenameFromDisposition('attachment; filename="PulsePay-Statement-2026-08.pdf"')).toBe('PulsePay-Statement-2026-08.pdf');
    expect(filenameFromDisposition('attachment; filename="../../etc/passwd"')).toBe('.._.._etc_passwd');
    expect(filenameFromDisposition(null)).toBeNull();
  });

  it('downloads the server’s PDF and sends only the dates', () => {
    const screen = code(read('app', 'transactions.tsx'));
    expect(screen).toContain('/api/transactions/statement.pdf?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}');
    expect(screen).toContain('downloadAndShare(');
    expect(screen).toContain('expectPdf: true');
    const modal = screen.slice(screen.indexOf('function StatementModal'));
    expect(modal).not.toMatch(/openingBalance|closingBalance|availableBalance/);
  });

  it('uses the same authenticated request path as every other call', () => {
    const api = read('lib', 'api.ts');
    const fn = api.slice(api.indexOf('export async function apiDownload'));
    expect(fn).toContain('await apiFetch(path, options)');
    expect(fn).toContain('shouldAttemptRefresh(');
    expect(fn).toContain('notifySessionExpired()');
  });
});

describe('report attachments', () => {
  const photo = { uri: 'file:///x.jpg', name: 'x.jpg', type: 'image/jpeg', size: 1000 };

  it('mirrors the server limits', () => {
    expect(attachmentProblem(photo, 0)).toBeNull();
    expect(attachmentProblem({ ...photo, type: 'application/pdf', name: 'x.pdf' }, 0)).toBeNull();
    expect(attachmentProblem(photo, MAX_ATTACHMENTS_PER_REPORT)).toMatch(/up to 5/);
    expect(attachmentProblem({ ...photo, size: 6 * 1024 * 1024 }, 0)).toMatch(/5 MB/);
    expect(attachmentProblem({ ...photo, type: 'text/html' }, 0)).toMatch(/photo/);
    expect(formatFileSize(2048)).toBe('2 KB');
  });

  it('every file goes to the report’s own endpoint, after the report exists', () => {
    expect(attachmentPath('PP-123456')).toBe('/api/support/tickets/PP-123456/attachments');
    expect(attachmentPath('PP-123456', 9)).toBe('/api/support/tickets/PP-123456/attachments/9');
    const create = code(read('app', 'support', 'create.tsx'));
    const success = create.slice(create.indexOf('onSuccess: async (ticket)'));
    expect(success.indexOf('api.upload(attachmentPath(ticket.reference)')).toBeLessThan(success.indexOf("pathname: '/support/[reference]'"));
    expect(create).toContain('uploadFailed');
  });

  it('the case screen lists and opens files, and adds them only when the server allows', () => {
    const detail = code(read('app', 'support', '[reference].tsx'));
    expect(detail).toContain('ticket.attachments');
    expect(detail).toContain('downloadAndShare({');
    expect(detail).toContain('attachmentPath(reference!)');
    expect(detail).toContain('!!ticket.canAddAttachments');
    expect(detail).toContain('canAdd={canAddFiles && !addAttachment.isPending}');
  });
});

describe('vault payout breakdown', () => {
  const mobile = code(read('app', 'vault-detail.tsx'));
  const web = code(readFileSync(join(ROOT, '..', 'pulsepay-web', 'src', 'pages', 'Vault.tsx'), 'utf8'));

  it('both apps show the server’s quote: what is saved, the penalty, and the payout', () => {
    for (const src of [mobile, web]) {
      expect(src).toContain('/withdraw-preview');
      expect(src).toMatch(/quote\??\.penalty\b/);
      expect(src).toMatch(/quote\??\.penaltyRateLabel/);
    }
    expect(mobile).toContain('formatNaira(quote.saved)');
    expect(mobile).toContain('formatNaira(quote.payout)');
  });

  it('neither app computes a penalty or a payout of its own', () => {
    for (const src of [mobile, web]) {
      expect(src).not.toMatch(/\*\s*0\.025|0\.025\s*\*/);
      expect(src).not.toMatch(/saved\s*-\s*penalty|savedAmount\)\s*\*/);
    }
  });
});

describe('PulsePay transfers over the bank rail', () => {
  it('a server-proven peer credit is labelled a transfer; the same row without the flag is not', () => {
    const row = { type: 'funding', direction: 'CREDIT', amount: '5000', status: 'completed' };
    expect(classifyTransaction(row).label).toBe('Money added');
    const peer = classifyTransaction({ ...row, counterpartyIsPulsePay: true });
    expect(peer).toMatchObject({ label: 'Transfer received', category: 'transfer', direction: 'in', icon: 'arrow-down-left' });
  });

  it('a refused bank transfer to a PulsePay account carries the account number into the PulsePay transfer', () => {
    expect(code(read('hooks', 'useMoneyError.ts'))).toContain("params: { account: String(hints.account) }");
    expect(code(read('app', 'send-external.tsx'))).toContain('describeError(err, { account: accountNumber })');
  });
});

describe('no SSO', () => {
  it('the PIN screen has no single sign-on branch and sends nobody to support', () => {
    const pin = read('app', '(auth)', 'pin-setup.tsx');
    expect(pin).not.toContain('PIN_SET_EMAIL_CODE_REQUIRED');
    expect(pin).not.toMatch(/signs in without a password/);
  });
});
