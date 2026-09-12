/**
 * A card transaction row must be openable, and must open the RIGHT thing.
 *
 * The rows on `card-detail.tsx` were inert `View`s. Everything a customer needs in order to query a
 * charge — the provider reference, the merchant's city, the exact time — was already on the row the
 * server sent, and none of it was reachable.
 *
 * ## The two hazards this pins shut
 *
 * 1. **`/transaction-detail` must not be pushed.** That route resolves its id against the WALLET
 *    `transactions` table. `card_transactions.id` is an independent sequence, so card #146 and
 *    wallet #146 both exist and pushing the card id renders an unrelated transfer as though it were
 *    this card charge. Wrong money on a receipt is a correctness defect, not a cosmetic one.
 *
 * 2. **No new route outside `CARD_SECTION_PREFIXES`.** Leaving the card section locks the PIN
 *    session and remounts the card screens (`useScreenInstance`), losing `mode` and the reveal
 *    state — so a customer would return from a receipt to a re-locked card.
 *
 * Asserted as SOURCE TEXT, because this project's Vitest setup cannot parse `react-native`'s Flow
 * entry point and so a screen cannot be imported. Same technique as `launchWiring.test.ts` and
 * `cardSectionPinGate.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE = path.join(__dirname, '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(MOBILE, rel), 'utf8').replace(/\r\n/g, '\n');
}

/** Comments stripped, so an assertion cannot pass against the prose explaining the fix. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const RAW = read('app/card-detail.tsx');
const SCREEN = codeOnly(RAW);

describe('the transaction row is tappable', () => {
  it('is a TouchableOpacity with an onPress, not an inert View', () => {
    /*
     * Anchored on the row's own style pair, which only the transaction row uses — so this cannot be
     * satisfied by some other tappable row elsewhere in the file.
     */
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
    /*
     * The direction has to be in WORDS. The row conveys it with a +/− glyph and a colour, and a
     * screen reader announces neither.
     */
    expect(element).toMatch(/'received'/);
    expect(element).toMatch(/'paid'/);
  });
});

describe('it does NOT leave the card section', () => {
  it('never pushes the wallet transaction-detail route', () => {
    /*
     * The identity collision. `card_transactions.id` is its own sequence, so this would show a
     * customer somebody else's wallet transaction under their card charge.
     */
    expect(SCREEN).not.toContain("'/transaction-detail'");
    expect(SCREEN).not.toContain('"/transaction-detail"');
    expect(SCREEN).not.toMatch(/router\.(push|replace|navigate)\([^)]*transaction-detail/);
  });

  it('adds no navigation at all for the receipt', () => {
    // Every router call in this file must still be one that existed before: back, or the card list.
    const pushes = SCREEN.match(/router\.(push|replace|navigate)\(([^)]*)\)/g) ?? [];
    for (const call of pushes) {
      expect(call).not.toMatch(/transaction/i);
    }
  });

  it('the mode it uses is a Mode, not a pathname', () => {
    // A `Record<Mode, string>` — so the compiler refuses a mode with no header title.
    expect(SCREEN).toContain("| 'transaction-detail'");
    expect(SCREEN).toContain("'transaction-detail': 'Transaction'");
  });

  it('the card section prefixes are unchanged', () => {
    /*
     * If a route HAD been added for this, it would have had to appear here — and adding it would
     * have widened the PIN-session boundary, which is a security surface, not a navigation detail.
     *
     * Read as text, not imported: `CardSessionContext` pulls in `react-native`, whose Flow entry
     * point this project's Vitest setup cannot parse. `freshScreenState.test.ts` duplicates the
     * same list for the same reason.
     */
    const prefixes = /CARD_SECTION_PREFIXES = \[([^\]]*)\]/.exec(
      read('context/CardSessionContext.tsx'),
    );
    expect(prefixes).not.toBeNull();
    expect(
      prefixes![1]!
        .split(',')
        .map((s) => s.trim().replace(/^'|'$/g, ''))
        .filter(Boolean),
    ).toEqual(['/cards', '/card-detail', '/create-card']);
  });
});

describe('back from the receipt returns to the list', () => {
  it('goBack sends transaction-detail to transactions, not to the card', () => {
    // Sliced to `BackHandler.addEventListener`, not to `BackHandler` — the bare name also appears
    // in this file's react-native import list, well ABOVE goBack, which would give an empty slice.
    const goBack = SCREEN.slice(
      SCREEN.indexOf('const goBack ='),
      SCREEN.indexOf('BackHandler.addEventListener'),
    );
    expect(goBack).not.toBe('');
    const branch = /mode === 'transaction-detail'\s*\)\s*\{([^}]*)\}/.exec(goBack);
    expect(branch, 'goBack must handle transaction-detail explicitly').not.toBeNull();
    expect(branch![1]).toContain("setMode('transactions')");
    // And it must not leave a stale selection behind for the next row that is opened.
    expect(branch![1]).toContain('setSelectedTxId(null)');
  });

  it('Android hardware back is already routed through goBack for every non-detail mode', () => {
    /*
     * The effect keys on `mode`, which the new mode is, so no dependency change was needed: every
     * mode except `'detail'` consumes hardware back and routes it through `goBack`.
     */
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
    // It is handed the row found in the list's own data.
    expect(SCREEN).toContain('(txQ.data ?? []).find((t) => t.id === selectedTxId)');
  });

  it('keeps the list query enabled while the receipt is open', () => {
    /*
     * Otherwise the query is disabled the instant a receipt opens and the row it is rendering can
     * be evicted from the cache underneath it.
     */
    expect(SCREEN).toContain(
      "enabled: (mode === 'transactions' || mode === 'transaction-detail') && !!cardId",
    );
  });

  it('handles the row having gone, rather than asserting it is there', () => {
    /*
     * `collapseExactFundingDuplicates` runs server-side, so a refetch can legitimately remove a row
     * while its receipt is open.
     */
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

  /*
   * `Type` used to be in this list and has been deliberately removed from the ticket.
   *
   * It rendered `tx.type` verbatim, so a card top-up receipt read `Type: CREDIT` — a raw database
   * enum, on a customer's screen, reported from a real device. The title above it already says what
   * the transaction was ("Card Top-Up", from `transactionTitle`) and the signed amount with its
   * direction icon already says which way the money went, so the row was a third statement of one
   * fact in machine vocabulary.
   *
   * The assertion is not merely deleted — it is inverted in `cardTicketPresentation.test.ts`, which
   * requires the row to be ABSENT and requires `tx.type` to still be what direction is derived
   * from. Deleting a row from a list like this one is otherwise indistinguishable from forgetting
   * it.
   */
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
    /*
     * The whole reason a row needed opening. Reading a provider reference off a screen and retyping
     * it into a support chat is where a dispute goes wrong — the same argument the PAN copy button
     * was added for.
     */
    expect(detail).toMatch(/label="Reference"[^/]*copyable/s);
  });

  it('prefers the namespaced provider reference and falls back for older rows', () => {
    /*
     * The three columns are deliberately never conflated (see the card_transactions schema note).
     * Historical rows predate the split and have only the legacy untyped one.
     */
    const order = ['providerReference', 'providerTransactionId', 'providerRef?.'];
    let at = -1;
    for (const field of order) {
      const next = detail.indexOf(field, at + 1);
      expect(next, `${field} must appear, after the previous one`).toBeGreaterThan(at);
      at = next;
    }
  });

  it('keeps the list’s money-direction rule rather than re-deriving it', () => {
    /*
     * Derived from type/status, NOT from the sign of `amount` — the ledger stores that unsigned, so
     * reading the sign would render every refund as a debit.
     */
    expect(detail).toContain("tx.type === 'CREDIT' || tx.status === 'REVERSED'");
    expect(detail).toContain("tx.status === 'SUCCESS'");
    expect(detail).toContain("{incoming ? '+' : '−'}");
  });

  it('reuses the list’s labelling helpers, so a title cannot differ between the two', () => {
    // `Refund to card` / `Card Top-Up` come from these, in lib/cardMerchants.ts.
    expect(detail).toContain('transactionTitle(tx)');
    expect(detail).toContain('ownOperationLabel(tx)');
    expect(detail).toContain('merchantLocation(tx)');
  });

  it('spells the status out instead of relying on colour alone', () => {
    // Colour is not available to every customer and is lost in a screenshot.
    expect(detail).toMatch(/label="Status"\s+value=\{settled \? 'Successful' : tx\.status\}/);
  });

  it('adds no spinner and no ActivityIndicator of its own', () => {
    expect(detail).not.toContain('ActivityIndicator');
  });
});
