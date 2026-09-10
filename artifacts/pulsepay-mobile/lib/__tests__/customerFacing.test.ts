import { describe, expect, it } from 'vitest';
import {
  customerGatewayReference,
  isInternalReference,
  sanitizeCustomerNote,
} from '../customerFacing';

/**
 * Two leaks of internal machinery onto a customer's receipt, both reported directly:
 * "why will customer be seeing admin refund" and "why the reference still showing". The server is
 * fixed at the source, but a receipt is built from the row that already exists, so these run on
 * READ and fix history too.
 */
describe('sanitizeCustomerNote strips internal operations wording', () => {
  it('removes "(admin-approved)" and tidies the separator it leaves behind', () => {
    // The exact reported note.
    expect(
      sanitizeCustomerNote('Refund (admin-approved) — transfer to FATAI GANIU (1100011303) failed.'),
    ).toBe('Refund — transfer to FATAI GANIU (1100011303) failed.');
  });

  it('keeps the customer\'s own facts — recipient and account number survive', () => {
    const out = sanitizeCustomerNote('Refund (admin-approved) — transfer to FATAI GANIU (1100011303) failed.');
    expect(out).toContain('FATAI GANIU');
    expect(out).toContain('(1100011303)');
    expect(out).not.toContain('admin');
  });

  it('drops a stranded leading separator when the parenthetical was at the front', () => {
    expect(sanitizeCustomerNote('(system) — vault auto-fund')).toBe('vault auto-fund');
  });

  it('strips the other internal tokens too', () => {
    for (const tok of ['(admin)', '(automated)', '(auto)', '(manual)', '(admin approved)']) {
      expect(sanitizeCustomerNote(`Refund ${tok} for you`), tok).not.toMatch(/admin|system|auto|manual/i);
    }
  });

  it('leaves an already-clean note untouched (the new server wording)', () => {
    const clean = 'Refund for your transfer to FATAI GANIU (1100011303), which could not be completed.';
    expect(sanitizeCustomerNote(clean)).toBe(clean);
  });

  it('handles null/empty', () => {
    expect(sanitizeCustomerNote(null)).toBe('');
    expect(sanitizeCustomerNote('   ')).toBe('');
  });
});

describe('isInternalReference hides PulsePay\'s own reconciliation keys', () => {
  it('flags the refund and auto-fund schemes', () => {
    expect(isInternalReference('XFER-REFUND-7')).toBe(true); // the reported one
    expect(isInternalReference('REFUND-1234')).toBe(true);
    expect(isInternalReference('VAULT-AF-9-2026-09-01')).toBe(true);
  });

  it('does NOT flag a transfer\'s own reference — that is customer-facing since #503', () => {
    expect(isInternalReference('PP-XFER-6')).toBe(false);
  });

  it('does not flag a provider or wallet reference, or nothing', () => {
    expect(isInternalReference('PP0BJDQ7JYRDRX')).toBe(false);
    expect(isInternalReference('4fd17eda-7bcf-40aa-9c11-2b0e3a2c9d10')).toBe(false);
    expect(isInternalReference(null)).toBe(false);
    expect(isInternalReference('')).toBe(false);
  });

  it('customerGatewayReference returns null for internal, the value otherwise', () => {
    expect(customerGatewayReference('XFER-REFUND-7')).toBeNull();
    expect(customerGatewayReference('PP-XFER-6')).toBe('PP-XFER-6');
    expect(customerGatewayReference(null)).toBeNull();
  });
});
