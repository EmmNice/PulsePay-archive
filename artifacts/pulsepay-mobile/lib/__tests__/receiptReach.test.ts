/**
 * Every completed payment ends on a receipt the customer can keep.
 * ─────────────────────────────────────────────────────────────────────────────
 * The export layer — a real PDF via expo-print, a real PNG via view-shot, both through the OS share
 * sheet — has been correct and complete for a while, and reached exactly ONE screen. Everywhere else
 * a payment ended in a tick, a sentence and a Done button:
 *
 *     Transfer Sent!
 *     ₦5,000.00 sent to ADAEZE OKONKWO
 *     [ Done ]
 *
 * No reference, no date, nothing to keep, and no way to send anybody proof — at the exact moment a
 * customer most wants it. To get a receipt for the payment they had made ten seconds earlier they
 * had to leave the screen, open Transactions, find the row and tap into it.
 *
 * Worse, the reference was in the response the whole time. Both transfer routes answer with a
 * `receipt` block and every bill route answers with the freshly re-read ledger row; the screens
 * called `await api.post(...)` and discarded it.
 *
 * These are source assertions because there is no way to mount an Expo screen in this suite. They
 * check reach and shared composition — the two things that decay — and the document's own fields are
 * covered by `receiptFromTransaction.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');
}

/** Comments stripped, so an assertion cannot pass against the prose explaining the fix. */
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
    // Five screens, one component. `PurchaseResult` builds the receipt and owns the share button, so
    // a sixth bill screen gets one by using the component everything else already uses.
    for (const screen of SUCCESS_SCREENS) {
      const src = stripComments(read('app', screen));
      expect(src, screen).toMatch(/<PurchaseResult[^>]*transaction=\{receiptTx\}/);
      expect(src, screen).toContain('setReceiptTx(');
    }
  });

  it('PurchaseResult builds the receipt and offers to share it', () => {
    const src = stripComments(read('components', 'PurchaseResult.tsx'));
    expect(src).toContain('buildTransactionReceipt(');
    expect(src).toContain('<ReceiptCard');
    expect(src).toContain('<ShareReceipt');
  });

  it('both transfer screens read the receipt block instead of discarding the response', () => {
    for (const screen of ['send-external.tsx', 'send-internal.tsx']) {
      const src = stripComments(read('app', screen));
      expect(src, screen).toContain('buildTransferReceipt(');
      expect(src, screen).toContain('<ShareReceipt');
      // The response is captured. `await api.post('/api/transfers/...` with no assignment is the bug.
      expect(src, screen).toMatch(/const sent = await api\.post</);
    }
  });

  it('the transaction detail screen shares the same builder and the same sheet', () => {
    /*
     * The screen that was already right. It keeps its richer card — a status timeline, copyable
     * fields, report-a-problem — but no longer composes the document or drives the export itself,
     * because a second implementation of the format sheet is where the two would drift.
     */
    const src = stripComments(read('app', 'transaction-detail.tsx'));
    expect(src).toContain('buildTransactionReceipt(');
    expect(src).toContain('<ShareReceipt');
    expect(src).not.toContain('exportReceiptPdf');
    expect(src).not.toContain('exportReceiptImage');
  });

  it('only the shared component drives an export', () => {
    // The whole point of extracting it. A screen calling the export layer directly is a screen that
    // can forget the cancelled-versus-failed distinction, or offer one format instead of two.
    const shared = stripComments(read('components', 'ShareReceipt.tsx'));
    expect(shared).toContain('exportReceiptPdf');
    expect(shared).toContain('exportReceiptImage');

    for (const screen of [...SUCCESS_SCREENS, 'send-external.tsx', 'send-internal.tsx', 'transaction-detail.tsx']) {
      const src = stripComments(read('app', screen));
      expect(src, screen).not.toMatch(/exportReceipt(Pdf|Image)\(/);
    }
  });

  it('a cancelled share is not reported as a failure', () => {
    // The customer closed the OS sheet. Telling them something went wrong invents a problem they
    // just avoided.
    const shared = read('components', 'ShareReceipt.tsx');
    expect(shared).toMatch(/reason !== 'CANCELLED'/);
  });

  it('the image is captured from a view the customer can actually see', () => {
    /*
     * `collapsable={false}` is required for view-shot on Android: without it the platform may flatten
     * the view out of the native hierarchy as an optimisation and `captureRef` has nothing to
     * photograph. It is the kind of invariant that is invisible until somebody's receipt is blank.
     */
    expect(read('components', 'ReceiptCard.tsx')).toContain('collapsable={false}');
  });

  it('offers the document alone when there is nothing on screen to photograph', () => {
    // An honest reduction, rather than capturing something the customer never saw.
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
    /*
     * Without this the chip is a shortcut to an empty form. The screen resolves the name itself once
     * the number is ten digits, so seeding the fields is enough — no new plumbing.
     */
    const src = stripComments(read('app', 'send-external.tsx'));
    expect(src).toContain('useLocalSearchParams<{');
    expect(src).toContain("useState(prefill.bank ?? '')");
    expect(src).toContain("useState(prefill.name ?? '')");
  });

  it('shows nothing at all when there are no recipients yet', () => {
    // An empty "Recent recipients" heading is a promise about a feature a new account cannot use.
    expect(screen()).toMatch(/recents\.length > 0 \?/);
  });

  it('renders the strip below the primary actions, not above them', () => {
    /*
     * Its height depends on a request. Above the two ways of sending money it would push them down
     * the screen a moment after the screen had settled — the same shift the dashboard was just fixed
     * for — and the rows are the reliable route for somebody who has never sent money.
     */
    const src = screen();
    expect(src.indexOf("group.id === 'move'")).toBeGreaterThan(src.indexOf('{group.items.map('));
  });

  it('names the recipient AND the account for a screen reader', () => {
    // Two people with the same first name are otherwise indistinguishable, on a screen where picking
    // the wrong one sends money to the wrong person.
    expect(read('app', '(tabs)', 'transfer.tsx')).toMatch(
      /accessibilityLabel=\{`Send money to \$\{name\}, account \$\{maskAccountForDisplay/,
    );
  });

  it('uses the same name and initials helpers as the transfer form', () => {
    // So a person looks identical wherever they are offered.
    const src = screen();
    expect(src).toContain('recipientInitials(');
    expect(src).toContain('recipientShortName(');
  });
});
