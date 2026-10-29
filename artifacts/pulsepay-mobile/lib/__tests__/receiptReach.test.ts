import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const SUCCESS_SCREENS = [
  'airtime.tsx',
  'data-plans.tsx',
  'cable.tsx',
  'broadband.tsx',
  'electricity.tsx',
];

describe('the receipt reaches every screen that completes a payment', () => {
  it('the bill screens hand their transaction to the shared result component', () => {
    for (const screen of SUCCESS_SCREENS) {
      const src = stripComments(read('app', screen));
      expect(src, screen).toMatch(/<PurchaseResult[^>]*transaction=\{receiptTx\}/);
      expect(src, screen).toContain('setReceiptTx(');
    }
  });

  it('PurchaseResult builds the receipt and offers to share it', () => {
    const src = stripComments(read('components', 'PurchaseResult.tsx'));
    expect(src).toContain('buildTransactionReceipt(');
    // A short summary on the result screen; the full receipt opens from it and can be shared.
    expect(src).not.toContain('<ReceiptCard');
    expect(src).toContain('<ViewFullReceipt');
    expect(src).toContain('<ShareReceipt');
  });

  it('both transfer screens read the receipt block instead of discarding the response', () => {
    for (const screen of ['send-external.tsx', 'send-internal.tsx']) {
      const src = stripComments(read('app', screen));
      expect(src, screen).toContain('buildTransferReceipt(');
      expect(src, screen).toContain('<ShareReceipt');
      expect(src, screen).toMatch(/const sent = await api\.post</);
    }
  });

  it('the transaction detail screen shares the same builder and the same sheet', () => {
    const src = stripComments(read('app', 'transaction-detail.tsx'));
    expect(src).toContain('buildTransactionReceipt(');
    expect(src).toContain('<ShareReceipt');
    expect(src).not.toContain('exportReceiptPdf');
    expect(src).not.toContain('exportReceiptImage');
  });

  it('only the shared component drives an export', () => {
    const shared = stripComments(read('components', 'ShareReceipt.tsx'));
    expect(shared).toContain('exportReceiptPdf');
    expect(shared).toContain('exportReceiptImage');

    for (const screen of [...SUCCESS_SCREENS, 'send-external.tsx', 'send-internal.tsx', 'transaction-detail.tsx']) {
      const src = stripComments(read('app', screen));
      expect(src, screen).not.toMatch(/exportReceipt(Pdf|Image)\(/);
    }
  });

  it('a cancelled share is not reported as a failure', () => {
    const shared = read('components', 'ShareReceipt.tsx');
    expect(shared).toMatch(/reason !== 'CANCELLED'/);
  });

  it('the image is captured from a view the customer can actually see', () => {
    expect(read('components', 'ReceiptCard.tsx')).toContain('collapsable={false}');
  });

  it('offers the document alone when there is nothing on screen to photograph', () => {
    const shared = read('components', 'ShareReceipt.tsx');
    expect(shared).toMatch(/captureRef\s*\n?\s*\?/);
  });
});

describe('recent recipients on the Send money screen', () => {
  const screen = () => stripComments(read('app', '(tabs)', 'transfer.tsx'));

  it('reads the beneficiaries PulsePay has been recording all along', () => {
    expect(screen()).toContain("'/api/transfers/beneficiaries'");
    expect(screen()).toContain('recentBeneficiaries(');
  });

  it('routes each recipient to the right screen, prefilled', () => {
    expect(screen()).toContain('beneficiaryDestination(');
    expect(screen()).toMatch(/router\.push\(\{ pathname: destination\.pathname, params: destination\.params \}/);
  });

  it('the bank form accepts that prefill', () => {
    const src = stripComments(read('app', 'send-external.tsx'));
    expect(src).toContain('useLocalSearchParams<{');
    expect(src).toContain("useState(prefill.bank ?? '')");
    expect(src).toContain("useState(prefill.name ?? '')");
  });

  it('shows nothing at all when there are no recipients yet', () => {
    expect(screen()).toMatch(/recents\.length > 0 \?/);
  });

  it('renders the strip below the primary actions, not above them', () => {
    const src = screen();
    expect(src.indexOf("group.id === 'move'")).toBeGreaterThan(src.indexOf('{group.items.map('));
  });

  it('names the recipient AND the account for a screen reader', () => {
    expect(read('app', '(tabs)', 'transfer.tsx')).toMatch(
      /accessibilityLabel=\{`Send money to \$\{name\}, account \$\{maskAccountForDisplay/,
    );
  });

  it('shows each recipient with their bank logo and the same short name as the transfer form', () => {
    const src = screen();
    expect(src).toContain('<BankLogo name={b.recipientBankName} code={b.recipientBankCode}');
    expect(src).toContain('recipientShortName(');
  });
});
