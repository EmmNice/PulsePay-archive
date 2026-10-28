import { describe, expect, it } from 'vitest';
import { billerIdFromText, markForTransaction } from '../counterpartyMark';

describe('the logo beside a payment', () => {
  it('names the biller a bill was paid to', () => {
    expect(billerIdFromText('Data bundle (Glo 35 MB) for 09154646379')).toBe('Glo');
    expect(billerIdFromText('Airtime MTN 08031234567')).toBe('MTN');
    expect(billerIdFromText('DStv Compact')).toBe('DSTV');
    expect(billerIdFromText('Ikeja Electric prepaid')).toBe('IKEJA');
    expect(billerIdFromText('Something else')).toBeNull();
  });

  it('uses the bank for a bank transfer, PulsePay for a PulsePay transfer, the biller for a bill', () => {
    expect(markForTransaction({ type: 'transfer_out', counterpartyBank: 'OPay', counterpartyBankLogoUrl: 'https://x/o.png' }))
      .toEqual({ kind: 'bank', name: 'OPay', logoUrl: 'https://x/o.png' });
    expect(markForTransaction({ type: 'transfer_out', counterpartyIsPulsePay: true })).toEqual({ kind: 'pulsepay' });
    expect(markForTransaction({ type: 'airtime', note: 'Airtime Glo 0915' })).toEqual({ kind: 'biller', id: 'Glo', billerKind: 'network' });
    expect(markForTransaction({ type: 'fee' })).toBeNull();
  });
});
