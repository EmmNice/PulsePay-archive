import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('the white header above dark screens', () => {
  const layout = strip(read('app/_layout.tsx'));

  it('defaults the root stack to no header', () => {
    expect(layout).toMatch(/<Stack\s+screenOptions=\{\{\s*headerShown:\s*false/);
  });

  it('leaves no route group able to inherit a visible header', () => {
    expect(layout).not.toMatch(/headerShown:\s*true/);
  });
});

describe('the CBN regulatory notice', () => {
  const reactivate = strip(read('app/(auth)/reactivate.tsx'));

  it('requires an explicit true rather than defaulting on', () => {
    expect(reactivate).toMatch(/params\.cbnCeiling === 'true'/);
    expect(reactivate).not.toMatch(/params\.cbnCeiling !== 'false'/);
  });

  it('still has copy for the case where the limit genuinely applies', () => {
    expect(reactivate).toMatch(/CBN regulatory notice/);
  });
});

describe('the blank Vault screen', () => {
  const vault = strip(read('app/vault-detail.tsx'));

  it('renders loading and error states', () => {
    expect(vault).toMatch(/vaultQ\.isLoading/);
    expect(vault).toMatch(/vaultQ\.isError/);
  });

  it('offers a retry rather than a dead end', () => {
    expect(vault).toMatch(/button-vault-retry/);
    expect(vault).toMatch(/vaultQ\.refetch\(\)/);
  });
});

describe('the downloaded receipt', () => {
  const tx = read('app/transaction-detail.tsx');

  it('never photographs the summary card', () => {
    expect(tx).not.toContain('receiptCardRef');
  });

  it('photographs the DOCUMENT, from the off-screen mount', () => {
    expect(tx).toContain('useReceiptDocumentCapture(receiptData())');
    expect(tx).toContain('captureRef={documentRef}');
    expect(tx).toContain('{documentNode}');
  });

  it('mounts the subject OUTSIDE the ScrollView, or the capture comes out blank', () => {
    const closeAt = tx.lastIndexOf('</ScrollView>');
    const mountAt = tx.indexOf('{documentNode}');
    expect(closeAt).toBeGreaterThan(-1);
    expect(mountAt).toBeGreaterThan(closeAt);
  });

  it('calls the hook above the early returns, because hooks are not conditional', () => {
    const hookAt = tx.indexOf('useReceiptDocumentCapture(');
    const firstReturn = tx.indexOf('if (isLoading) {');
    expect(hookAt).toBeGreaterThan(-1);
    expect(firstReturn).toBeGreaterThan(hookAt);
  });

  it('keeps the share row inside the full receipt too', () => {
    expect(tx).toContain('<ViewFullReceipt receipt={receiptData()} />');
    expect(tx).toMatch(/<ShareReceipt[\s\S]{0,300}label="Share receipt"/);
  });
});

describe('the purchase copy reads like a bank', () => {
  const outcome = read('lib/purchaseOutcome.ts');

  it('does not promise a delivery time it cannot keep', () => {
    expect(outcome).not.toMatch(/lands within a minute/i);
  });

  it('still guarantees an automatic refund', () => {
    expect(outcome).toMatch(/refunded automatically/i);
    expect(outcome).toMatch(/refunded in full/i);
  });

  it('names the state plainly in every branch', () => {
    for (const title of ['Transaction successful', 'Transaction in progress', 'Transaction not completed']) {
      expect(outcome).toContain(title);
    }
  });
});

describe('the transaction screen follows Kuda', () => {
  const src = readFileSync(path.join(__dirname, '..', '..', 'app', 'transaction-detail.tsx'), 'utf8');
  it('has the status card with its steps, the logo beside who it went to, and the two actions', () => {
    expect(src).toContain('testID="tx-status-card"');
    expect(src).toContain('<CounterpartyLogo spec={mark}');
    expect(src).toContain("Recipient hasn&apos;t received the money?");
    expect(src).toContain('Report an issue');
    expect(src).toContain('Repeat transaction');
  });
  it('reports with the transaction attached, so support sees which payment', () => {
    expect(src).toMatch(/transactionId: String\(tx\.id\)/);
    expect(src).toContain("report('money_not_received')");
  });
});
