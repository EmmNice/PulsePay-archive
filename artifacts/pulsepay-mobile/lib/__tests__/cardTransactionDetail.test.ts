import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE = path.join(__dirname, '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(MOBILE, rel), 'utf8').replace(/\r\n/g, '\n');
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const RAW = read('app/card-detail.tsx');
const SCREEN = codeOnly(RAW);

describe('the transaction row is tappable', () => {
  it('is a TouchableOpacity with an onPress, not an inert View', () => {
    const rowAt = SCREEN.indexOf('styles.transactionRow');
    expect(rowAt).toBeGreaterThan(-1);
    const opener = SCREEN.lastIndexOf('<', rowAt);
    const element = SCREEN.slice(opener, rowAt);
    expect(element).toContain('TouchableOpacity');
    expect(element).toContain('onPress');
  });

  it('opens the transaction-detail mode and remembers which row', () => {
    expect(SCREEN).toContain("setMode('transaction-detail')");
    expect(SCREEN).toContain('setSelectedTxId(tx.id)');
  });

  it('is announced to a screen reader as a button, with a useful label', () => {
    const rowAt = SCREEN.indexOf('styles.transactionRow');
    const element = SCREEN.slice(SCREEN.lastIndexOf('<', rowAt), rowAt);
    expect(element).toContain('accessibilityRole="button"');
    expect(element).toContain('accessibilityLabel');
    expect(element).toMatch(/'received'/);
    expect(element).toMatch(/'paid'/);
  });
});

describe('it does NOT leave the card section', () => {
  it('never pushes the wallet transaction-detail route', () => {
    expect(SCREEN).not.toContain("'/transaction-detail'");
    expect(SCREEN).not.toContain('"/transaction-detail"');
    expect(SCREEN).not.toMatch(/router\.(push|replace|navigate)\([^)]*transaction-detail/);
  });

  it('adds no navigation at all for the receipt', () => {
    const pushes = SCREEN.match(/router\.(push|replace|navigate)\(([^)]*)\)/g) ?? [];
    for (const call of pushes) {
      expect(call).not.toMatch(/transaction/i);
    }
  });

  it('the mode it uses is a Mode, not a pathname', () => {
    expect(SCREEN).toContain("| 'transaction-detail'");
    expect(SCREEN).toContain("'transaction-detail': 'Transaction'");
  });

  it('the card section prefixes are unchanged', () => {
    const prefixes = /CARD_SECTION_PREFIXES = \[([^\]]*)\]/.exec(
      read('context/CardSessionContext.tsx'),
    );
    expect(prefixes).not.toBeNull();
    expect(
      prefixes![1]!
        .split(',')
        .map((s) => s.trim().replace(/^'|'$/g, ''))
        .filter(Boolean),
    ).toEqual(['/cards', '/card-detail', '/create-card', '/card-usd-verify']);
  });
});

describe('back from the receipt returns to the list', () => {
  it('goBack sends transaction-detail to transactions, not to the card', () => {
    const goBack = SCREEN.slice(
      SCREEN.indexOf('const goBack ='),
      SCREEN.indexOf('BackHandler.addEventListener'),
    );
    expect(goBack).not.toBe('');
    const branch = /mode === 'transaction-detail'\s*\)\s*\{([^}]*)\}/.exec(goBack);
    expect(branch, 'goBack must handle transaction-detail explicitly').not.toBeNull();
    expect(branch![1]).toContain("setMode('transactions')");
    expect(branch![1]).toContain('setSelectedTxId(null)');
  });

  it('Android hardware back is already routed through goBack for every non-detail mode', () => {
    expect(SCREEN).toMatch(/BackHandler\.addEventListener/);
    expect(SCREEN).toMatch(/if \(mode === 'detail'\) return false;/);
    expect(SCREEN).toMatch(/\}, \[mode, cardPinStep, newCardPin\]\);/);
  });
});

describe('the receipt is built from the row already fetched', () => {
  it('needs no new endpoint', () => {
    const detail = SCREEN.slice(SCREEN.indexOf('function CardTransactionDetail'));
    expect(detail).not.toContain('useQuery');
    expect(detail).not.toContain('api.get');
    expect(SCREEN).toContain('(txQ.data ?? []).find((t) => t.id === selectedTxId)');
  });

  it('keeps the list query enabled while the receipt is open', () => {
    expect(SCREEN).toContain(
      "enabled: (mode === 'transactions' || mode === 'transaction-detail') && !!cardId",
    );
  });

  it('handles the row having gone, rather than asserting it is there', () => {
    const detail = SCREEN.slice(SCREEN.indexOf('function CardTransactionDetail'));
    expect(detail).toContain('if (!tx)');
    expect(detail).toMatch(/no longer listed/);
  });
});

describe('what the receipt shows', () => {
  const detail = SCREEN.slice(
    SCREEN.indexOf('function CardTransactionDetail'),
    SCREEN.indexOf('function RevealRow'),
  );

  it('found the component', () => {
    expect(detail).not.toBe('');
  });

  it.each([
    ['Status', /label="Status"/],
    ['Date', /label="Date"/],
    ['Time', /label="Time"/],
    ['Merchant', /label="Merchant"/],
    ['Location', /label="Location"/],
    ['Reference', /label="Reference"/],
  ])('shows %s', (_name, pattern) => {
    expect(detail).toMatch(pattern);
  });

  it('makes the reference copyable, using the file’s existing RevealRow affordance', () => {
    expect(detail).toMatch(/label="Reference"[^/]*copyable/s);
  });

  it('prefers the namespaced provider reference and falls back for older rows', () => {
    const order = ['providerReference', 'providerTransactionId', 'providerRef?.'];
    let at = -1;
    for (const field of order) {
      const next = detail.indexOf(field, at + 1);
      expect(next, `${field} must appear, after the previous one`).toBeGreaterThan(at);
      at = next;
    }
  });

  it('keeps the list’s money-direction rule rather than re-deriving it', () => {
    expect(detail).toContain("tx.type === 'CREDIT' || tx.status === 'REVERSED'");
    expect(detail).toContain("tx.status === 'SUCCESS'");
    expect(detail).toContain("{incoming ? '+' : '−'}");
  });

  it('reuses the list’s labelling helpers, so a title cannot differ between the two', () => {
    expect(detail).toContain('transactionTitle(tx)');
    expect(detail).toContain('ownOperationLabel(tx)');
    expect(detail).toContain('merchantLocation(tx)');
  });

  it('spells the status out instead of relying on colour alone', () => {
    expect(detail).toMatch(/label="Status"\s+value=\{settled \? 'Successful' : tx\.status\}/);
  });

  it('adds no spinner and no ActivityIndicator of its own', () => {
    expect(detail).not.toContain('ActivityIndicator');
  });
});
