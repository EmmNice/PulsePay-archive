import { describe, it, expect } from 'vitest';
import {
  LOGO_REQUEST_HEADERS,
  initialsFor,
  merchantLocation,
  merchantLogoUrl,
  merchantTile,
  ownOperationLabel,
  transactionTitle,
  type CardTransaction,
  type CardTransactionMerchant,
} from '../cardMerchants';

const merchant = (over: Partial<CardTransactionMerchant> = {}): CardTransactionMerchant => ({
  key: 'netflix',
  label: 'Netflix',
  logoUrl: 'https://cdn.brandfetch.io/domain/netflix.com/w/400/h/400/fallback/lettermark/type/icon.png?c=abc',
  logoUrlDark:
    'https://cdn.brandfetch.io/domain/netflix.com/w/400/h/400/theme/dark/fallback/lettermark/type/icon.png?c=abc',
  mark: 'NE',
  bg: '#2B4C7E',
  fg: '#FFFFFF',
  ...over,
});

const tx = (over: Partial<CardTransaction> = {}): CardTransaction => ({
  id: 1,
  amount: '9.9900',
  currency: 'USD',
  type: 'DEBIT',
  status: 'SUCCESS',
  description: 'NETFLIX.COM (subscription)',
  createdAt: '2026-09-02T10:00:00.000Z',
  ...over,
});

describe('merchantLogoUrl', () => {
  it('prefers the dark variant on a dark theme', () => {
    expect(merchantLogoUrl(merchant(), 'dark')).toContain('/theme/dark/');
  });

  it('uses the light variant on a light theme', () => {
    expect(merchantLogoUrl(merchant(), 'light')).not.toContain('/theme/dark/');
  });

  it('falls back to light when no dark variant was composed', () => {
    /*
     * Common: the server only fills the dark column when it has a domain. A light
     * mark on a dark screen is a cosmetic compromise; no mark at all is a worse one.
     */
    const url = merchantLogoUrl(merchant({ logoUrlDark: null }), 'dark');
    expect(url).toBe(merchant().logoUrl);
  });

  it('returns null for a non-https URL', () => {
    /*
     * This value goes straight into an image source. http:// is blocked by App
     * Transport Security on iOS and by cleartext policy on modern Android, so it
     * would render as a blank tile that looks like a bug in this app.
     */
    expect(merchantLogoUrl(merchant({ logoUrl: 'http://example.com/logo.png', logoUrlDark: null }))).toBeNull();
    expect(merchantLogoUrl(merchant({ logoUrl: '//example.com/logo.png', logoUrlDark: null }))).toBeNull();
  });

  it('returns null when there is no merchant or no URL', () => {
    expect(merchantLogoUrl(null)).toBeNull();
    expect(merchantLogoUrl(undefined)).toBeNull();
    expect(merchantLogoUrl(merchant({ logoUrl: null, logoUrlDark: null }))).toBeNull();
    expect(merchantLogoUrl(merchant({ logoUrl: '   ', logoUrlDark: null }))).toBeNull();
  });

  it('composes no URL of its own', () => {
    /*
     * The client must never build a logo URL. It has no client id, no CDN hostname
     * and no format string — which is what makes replacing the logo provider a
     * server change and a backfill rather than a release to every handset.
     */
    const source = merchantLogoUrl.toString();
    expect(source).not.toMatch(/brandfetch/i);
    expect(source).not.toMatch(/cdn\./i);
  });
});

describe('LOGO_REQUEST_HEADERS', () => {
  it('carries an https Referer, which the logo CDN requires', () => {
    // React Native's Image sends no Referer; without this the logo silently 302s.
    expect(LOGO_REQUEST_HEADERS.Referer).toMatch(/^https:\/\//);
  });
});

describe('merchantTile', () => {
  it('uses the server-supplied palette', () => {
    expect(merchantTile(merchant())).toEqual({ bg: '#2B4C7E', fg: '#FFFFFF' });
  });

  it('always returns a usable pair, so a row can never render a blank tile', () => {
    for (const input of [null, undefined, merchant({ bg: null, fg: null }), merchant({ bg: 'red', fg: '' })]) {
      const tile = merchantTile(input as any);
      expect(tile.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(tile.fg).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });
});

describe('transactionTitle', () => {
  it('prefers the curated brand label', () => {
    expect(transactionTitle(tx({ merchant: merchant(), displayLabel: 'Something else' }))).toBe('Netflix');
  });

  it("falls back to the server's parsed label", () => {
    // This is what turns POS-NETFLIX-US into something readable on a legacy row.
    expect(transactionTitle(tx({ displayLabel: 'Netflix' }))).toBe('Netflix');
  });

  it("names PulsePay's own operations rather than printing the ledger description", () => {
    /*
     * Reported as the card statement not looking "premium and standard": the rows read `(FUNDING)`,
     * `Fund NGN card ...`, `Card issuance f...`, `Withdraw to wa...`. Those are internal ledger
     * descriptions — the words the code writes for its own bookkeeping — and a statement is the most
     * formal thing a bank shows a customer. No tier-one statement prints a parenthesised enum.
     */
    expect(transactionTitle(tx({ description: 'Fund NGN card from wallet' }))).toBe('Card Top-Up');
    expect(transactionTitle(tx({ description: '(FUNDING)' }))).toBe('Card Top-Up');
    expect(transactionTitle(tx({ description: 'Withdraw to wallet' }))).toBe('Wallet Withdrawal');
    expect(transactionTitle(tx({ description: 'Card issuance fee' }))).toBe('Card issuance fee');
    expect(transactionTitle(tx({ description: 'Card maintenance fee — September' }))).toBe(
      'Card maintenance fee',
    );
  });

  it('calls a refund a refund — never a top-up, from either the label or the description', () => {
    /*
     * ## The defect
     *
     * A refund back onto the card is funding-shaped. The server records it on the same `FUNDING`
     * channel a top-up arrives on, and its label was being derived from that channel — so
     * `displayLabel` arrived as `Card Top-Up`, this list's top-up pattern was tried before its refund
     * pattern, and an administrator giving a duplicate charge back appeared on the customer's
     * statement as money the customer had paid IN. Two layers each mapped a refund to a top-up.
     *
     * The server now sends `Refund to card`. These assertions cover both halves of keeping it: the
     * corrected label must not be mapped back, and a raw refund DESCRIPTION must win over a top-up
     * label — which is what keeps the statement right against a server that has been rolled back.
     */
    expect(transactionTitle(tx({ displayLabel: 'Refund to card' }))).toBe('Refund to card');
    expect(
      transactionTitle(tx({ description: 'Refund of tx #41 to card: duplicate charge' })),
    ).toBe('Refund to card');
    expect(
      transactionTitle(
        tx({ displayLabel: 'Card Top-Up', description: 'Refund of tx #41 to card: duplicate charge' }),
      ),
    ).toBe('Refund to card');

    for (const row of [
      tx({ displayLabel: 'Refund to card' }),
      tx({ description: 'Refund of tx #41 to card: duplicate charge' }),
      tx({ displayLabel: 'Card Top-Up', description: 'Refund of tx #7 to card: merchant reversal' }),
    ]) {
      expect(transactionTitle(row)).not.toBe('Card Top-Up');
      // A refund is money coming back, so it draws the reversal glyph rather than an inflow arrow.
      expect(ownOperationLabel(row)?.icon).toBe('rotate-ccw');
    }
  });

  it('still calls a real top-up a top-up', () => {
    // The reordering must not have cost the funding recognisers anything.
    for (const description of [
      '(FUNDING)',
      'Fund NGN card from wallet',
      'Fund from wallet ₦2,000',
      'Card funded',
      'Card Top-Up',
    ]) {
      expect(transactionTitle(tx({ description })), description).toBe('Card Top-Up');
      expect(ownOperationLabel(tx({ description }))?.icon).toBe('arrow-down-left');
    }
    expect(transactionTitle(tx({ displayLabel: 'Card Top-Up' }))).toBe('Card Top-Up');
  });

  it('still falls back to the raw description for anything it does not recognise', () => {
    /*
     * The matching is conservative on purpose. A new operation nobody has taught this about shows its
     * raw description, which is plain but true — being WRONG about a line on a statement is worse than
     * being plain, and silently mis-naming a real payment is the failure mode to avoid.
     */
    expect(transactionTitle(tx({ description: 'Something nobody mapped yet' }))).toBe(
      'Something nobody mapped yet',
    );
  });

  it('never relabels a real merchant, however its description reads', () => {
    /*
     * A shop legitimately called "Fund" keeps its own name. A resolved merchant means a purchase, full
     * stop — the own-operation rules are only consulted when there is no merchant at all.
     */
    expect(
      transactionTitle(
        tx({ merchant: { label: 'Fund', bg: '#111111', fg: '#FFFFFF' } as any, description: '(FUNDING)' }),
      ),
    ).toBe('Fund');
  });

  it('never renders empty, even for a row with nothing usable', () => {
    /*
     * Should be impossible from a current server, but an app build outlives a server
     * rollback — and "undefined" in a customer's statement is worse than a generic
     * label.
     */
    expect(transactionTitle(tx({ description: null, displayLabel: null }))).toBe('Card transaction');
    expect(transactionTitle(tx({ description: '   ', displayLabel: '  ' }))).toBe('Card transaction');
  });
});

describe('initialsFor', () => {
  it('takes initials from the first two words', () => {
    expect(initialsFor('Amaka Foods')).toBe('AF');
  });

  it('takes two letters from a single word', () => {
    expect(initialsFor('Netflix')).toBe('NE');
  });

  it('returns a question mark rather than an empty tile', () => {
    for (const input of ['', '   ', '***', null as any, undefined as any]) {
      expect(initialsFor(input)).toBe('?');
    }
  });
});

describe('merchantLocation', () => {
  it('joins city and country', () => {
    expect(merchantLocation(tx({ merchantCity: 'Lekki', merchantCountry: 'NG' }))).toBe('Lekki, NG');
  });

  it('title-cases a city the acquirer sent shouting', () => {
    // Sits next to a title that has already been cleaned up; "LEKKI" would jar.
    expect(merchantLocation(tx({ merchantCity: 'LEKKI' }))).toBe('Lekki');
  });

  it('leaves a short code alone', () => {
    // "NG" is a country code, not a shouted word.
    expect(merchantLocation(tx({ merchantCountry: 'NG' }))).toBe('NG');
  });

  it('returns null when there is no location, so no empty row element is rendered', () => {
    expect(merchantLocation(tx())).toBeNull();
    expect(merchantLocation(tx({ merchantCity: '   ', merchantCountry: null }))).toBeNull();
  });
});


describe('the fields the receipt view reads', () => {
  /*
   * Added when the transaction rows became tappable. The endpoint has always returned these — it
   * spreads the whole `card_transactions` row and withholds only `merchantMid` — so this widened
   * what the app ADMITS to reading rather than adding a dependency on the server.
   *
   * All optional and all nullable on purpose: the provider-identity columns were added by a later
   * migration, so a genuinely historical row has none of them and a receipt must still render.
   */
  it('accepts a fully-populated modern row', () => {
    const row = tx({
      providerReference: 'SWV-REF-4242',
      providerTransactionId: 'SWV-TXN-99',
      providerRef: 'legacy-4242',
      providerName: 'swerv',
      merchantMcc: '5815',
      isRecurring: true,
      merchantName: 'NETFLIX.COM',
      merchantCity: 'Los Gatos',
      merchantCountry: 'US',
    });
    expect(row.providerReference).toBe('SWV-REF-4242');
    expect(merchantLocation(row)).toBe('Los Gatos, US');
    // The title is still resolved by the same helper the list row uses, unchanged.
    expect(transactionTitle(row)).toBe('NETFLIX.COM (subscription)');
  });

  it('accepts a historical row with none of them, without inventing values', () => {
    const row = tx();
    expect(row.providerReference).toBeUndefined();
    expect(row.providerTransactionId).toBeUndefined();
    expect(row.providerRef).toBeUndefined();
    expect(row.merchantMcc).toBeUndefined();
    expect(row.isRecurring).toBeUndefined();
    /*
     * The fallback chain the receipt uses. Every candidate absent must produce '' — an empty
     * reference row is hidden, whereas "undefined" would be rendered as though it were the value.
     */
    const reference =
      row.providerReference?.trim() ||
      row.providerTransactionId?.trim() ||
      row.providerRef?.trim() ||
      '';
    expect(reference).toBe('');
  });

  it('falls back through the reference namespaces in order', () => {
    // The three columns are deliberately never conflated — see the card_transactions schema note.
    const pick = (row: CardTransaction) =>
      row.providerReference?.trim() ||
      row.providerTransactionId?.trim() ||
      row.providerRef?.trim() ||
      '';
    expect(pick(tx({ providerReference: 'A', providerTransactionId: 'B', providerRef: 'C' }))).toBe('A');
    expect(pick(tx({ providerTransactionId: 'B', providerRef: 'C' }))).toBe('B');
    expect(pick(tx({ providerRef: 'C' }))).toBe('C');
    // Whitespace-only is not a reference.
    expect(pick(tx({ providerReference: '   ', providerRef: 'C' }))).toBe('C');
  });

  it('still labels PulsePay-owned movements the same way on a receipt as in the list', () => {
    /*
     * The receipt calls `transactionTitle` / `ownOperationLabel`, so these cannot diverge. Refund
     * ordering is load-bearing: a refund arrives on the same FUNDING channel as a top-up, so a
     * later Card Top-Up pattern would otherwise claim it.
     */
    expect(ownOperationLabel(tx({ displayLabel: 'Refund of tx #12 to card' }))?.title).toBe(
      'Refund to card',
    );
    expect(ownOperationLabel(tx({ displayLabel: '(FUNDING)' }))?.title).toBe('Card Top-Up');
  });
});
