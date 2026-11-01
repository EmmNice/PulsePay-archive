import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LOGO_REQUEST_HEADERS,
  cardNetworkOf,
  merchantFromSummary,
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
    const url = merchantLogoUrl(merchant({ logoUrlDark: null }), 'dark');
    expect(url).toBe(merchant().logoUrl);
  });

  it('returns null for a non-https URL', () => {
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
    const source = merchantLogoUrl.toString();
    expect(source).not.toMatch(/brandfetch/i);
    expect(source).not.toMatch(/cdn\./i);
  });
});

describe('LOGO_REQUEST_HEADERS', () => {
  it('carries an https Referer, which the logo CDN requires', () => {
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
    expect(transactionTitle(tx({ displayLabel: 'Netflix' }))).toBe('Netflix');
  });

  it("names PulsePay's own operations rather than printing the ledger description", () => {
    expect(transactionTitle(tx({ description: 'Fund NGN card from wallet' }))).toBe('Card Top-Up');
    expect(transactionTitle(tx({ description: '(FUNDING)' }))).toBe('Card Top-Up');
    expect(transactionTitle(tx({ description: 'Withdraw to wallet' }))).toBe('Wallet Withdrawal');
    expect(transactionTitle(tx({ description: 'Card issuance fee' }))).toBe('Card issuance fee');
    expect(transactionTitle(tx({ description: 'Card maintenance fee — September' }))).toBe(
      'Card maintenance fee',
    );
  });

  it('calls a refund a refund — never a top-up, from either the label or the description', () => {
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
      expect(ownOperationLabel(row)?.icon).toBe('rotate-ccw');
    }
  });

  it('still calls a real top-up a top-up', () => {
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
    expect(transactionTitle(tx({ description: 'Something nobody mapped yet' }))).toBe(
      'Something nobody mapped yet',
    );
  });

  it('never relabels a real merchant, however its description reads', () => {
    expect(
      transactionTitle(
        tx({ merchant: { label: 'Fund', bg: '#111111', fg: '#FFFFFF' } as any, description: '(FUNDING)' }),
      ),
    ).toBe('Fund');
  });

  it('never renders empty, even for a row with nothing usable', () => {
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
    expect(merchantLocation(tx({ merchantCity: 'LEKKI' }))).toBe('Lekki');
  });

  it('leaves a short code alone', () => {
    expect(merchantLocation(tx({ merchantCountry: 'NG' }))).toBe('NG');
  });

  it('returns null when there is no location, so no empty row element is rendered', () => {
    expect(merchantLocation(tx())).toBeNull();
    expect(merchantLocation(tx({ merchantCity: '   ', merchantCountry: null }))).toBeNull();
  });
});

describe('the fields the receipt view reads', () => {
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
    expect(transactionTitle(row)).toBe('NETFLIX.COM (subscription)');
  });

  it('accepts a historical row with none of them, without inventing values', () => {
    const row = tx();
    expect(row.providerReference).toBeUndefined();
    expect(row.providerTransactionId).toBeUndefined();
    expect(row.providerRef).toBeUndefined();
    expect(row.merchantMcc).toBeUndefined();
    expect(row.isRecurring).toBeUndefined();
    const reference =
      row.providerReference?.trim() ||
      row.providerTransactionId?.trim() ||
      row.providerRef?.trim() ||
      '';
    expect(reference).toBe('');
  });

  it('falls back through the reference namespaces in order', () => {
    const pick = (row: CardTransaction) =>
      row.providerReference?.trim() ||
      row.providerTransactionId?.trim() ||
      row.providerRef?.trim() ||
      '';
    expect(pick(tx({ providerReference: 'A', providerTransactionId: 'B', providerRef: 'C' }))).toBe('A');
    expect(pick(tx({ providerTransactionId: 'B', providerRef: 'C' }))).toBe('B');
    expect(pick(tx({ providerRef: 'C' }))).toBe('C');
    expect(pick(tx({ providerReference: '   ', providerRef: 'C' }))).toBe('C');
  });

  it('still labels PulsePay-owned movements the same way on a receipt as in the list', () => {
    expect(ownOperationLabel(tx({ displayLabel: 'Refund of tx #12 to card' }))?.title).toBe(
      'Refund to card',
    );
    expect(ownOperationLabel(tx({ displayLabel: '(FUNDING)' }))?.title).toBe('Card Top-Up');
  });
});

describe('the card network stands in for a missing merchant logo', () => {
  it('recognises the three networks PulsePay issues, in any case', () => {
    expect(cardNetworkOf('visa')).toBe('VISA');
    expect(cardNetworkOf(' Mastercard ')).toBe('MASTERCARD');
    expect(cardNetworkOf('VERVE')).toBe('VERVE');
    expect(cardNetworkOf('amex')).toBeNull();
    expect(cardNetworkOf(null)).toBeNull();
  });

  it('draws the network mark when there is no logo, before falling back to initials', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'components', 'MerchantMark.tsx'), 'utf8');
    expect(src).toContain('if (!showLogo && scheme)');
    for (const mark of ['VisaMark', 'MastercardMark', 'VerveMark']) expect(src).toContain(`<${mark}`);
  });

  it('gives subscriptions the same logo shape as card transactions', () => {
    expect(merchantFromSummary({ merchantKey: 'netflix', label: 'Netflix', logoUrl: 'https://x/n.png' })).toEqual({
      key: 'netflix', label: 'Netflix', logoUrl: 'https://x/n.png', logoUrlDark: null, mark: null, bg: null, fg: null,
    });
  });
});
