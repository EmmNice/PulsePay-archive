import { describe, expect, it } from 'vitest';
import { parseFinPaymentCommand } from '../commandParser';
import type { FinPaymentCommandOptions } from '../commandParser';

const options: FinPaymentCommandOptions = {
  networks: [
    { id: 'mtn', label: 'MTN' },
    { id: 'airtel', label: 'Airtel' },
  ],
  cableProviders: [
    { id: 'dstv', label: 'DStv' },
    { id: 'gotv', label: 'GOtv' },
  ],
  electricityProviders: [{ id: 'ikeja', label: 'Ikeja Electric' }],
};

describe('parseFinPaymentCommand', () => {
  it('extracts a bank transfer request without trusting an unverified recipient name', () => {
    expect(
      parseFinPaymentCommand(
        'Please send N5k to account 0123456789 at GTBank',
        options,
      ),
    ).toEqual({
      kind: 'transfer',
      amount: 5000,
      accountNumber: '0123456789',
      bankSearch: 'GTBank',
    });
  });

  it('only treats a ten-digit value as an account when the request identifies it as one', () => {
    expect(
      parseFinPaymentCommand('Send ₦5,000 to Ada', options),
    ).toEqual({
      kind: 'transfer',
      amount: 5000,
    });
  });

  it('extracts an airtime request and the explicitly named network', () => {
    expect(
      parseFinPaymentCommand('Buy ₦500 airtime for 0803-123-4567 on MTN', options),
    ).toEqual({
      kind: 'airtime',
      amount: 500,
      phoneNumber: '08031234567',
      network: 'mtn',
    });
  });

  it('does not mistake a data size for a naira amount', () => {
    expect(
      parseFinPaymentCommand('Buy a 5GB data bundle for 08031234567', options),
    ).toEqual({
      kind: 'data',
      phoneNumber: '08031234567',
    });
  });

  it('extracts an electricity provider, prepaid meter number, and amount', () => {
    expect(
      parseFinPaymentCommand(
        'Pay ₦2,000 prepaid electricity for meter number 12345678901 on Ikeja Electric',
        options,
      ),
    ).toEqual({
      kind: 'electricity',
      amount: 2000,
      provider: 'ikeja',
      meterNumber: '12345678901',
      meterType: 'prepaid',
    });
  });

  it('extracts a cable provider and smartcard number', () => {
    expect(
      parseFinPaymentCommand('Renew DStv using smartcard 12345678901', options),
    ).toEqual({
      kind: 'cable',
      provider: 'dstv',
      smartcardNumber: '12345678901',
    });
  });

  it('does not guess when the payment intent is unclear', () => {
    expect(parseFinPaymentCommand('I need help with a payment', options)).toBeNull();
  });
});
