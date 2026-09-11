import { describe, it, expect } from 'vitest';
import {
  LOGO_REQUEST_HEADERS,
  initialsFor,
  merchantLocation,
  merchantLogoUrl,
  merchantTile,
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
    expect(transactionTitle(tx({ description: 'Fund NGN card from wallet' }))).toBe('Card funded');
    expect(transactionTitle(tx({ description: '(FUNDING)' }))).toBe('Card funded');
    expect(transactionTitle(tx({ description: 'Withdraw to wallet' }))).toBe('Withdrawal to wallet');
    expect(transactionTitle(tx({ description: 'Card issuance fee' }))).toBe('Card issuance fee');
    expect(transactionTitle(tx({ description: 'Card maintenance fee — September' }))).toBe(
      'Card maintenance fee',
    );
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
