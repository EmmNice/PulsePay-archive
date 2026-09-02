/**
 * QR logic on the device.
 *
 * Three things here are worth more than they look:
 *
 * 1. **`amount === null` is not zero.** A fixed code with no amount baked in means
 *    "the payer types what they owe". 9PSB return `null` for it. A screen that
 *    formatted that as ₦0.00 would tell a customer the code is asking for nothing,
 *    and a merchant that their code is broken.
 *
 * 2. **The blocker is ONE step, not a list.** The prerequisites are strictly
 *    ordered, so telling somebody to chase a missing TIN when they have not been
 *    approved as a business yet is noise that makes the real next action harder to
 *    find.
 *
 * 3. **A valid code we cannot pay is reported as unsupported, not invalid.** 9PSB
 *    expose no endpoint that settles a scanned third-party NIBSS code. Calling it
 *    invalid would send the customer to argue with a merchant whose code works.
 */
import { describe, it, expect } from 'vitest';
import {
  describeQrCode,
  formatQrAmount,
  interpretDecode,
  isLikelyPaymentQr,
  qrBlocker,
  type QrCodeSummary,
} from '../qrCode';

/** A real 9PSB fixed code. Note the space inside the merchant name. */
const REAL_CODE =
  '0002010102111531**999166**999166****M000003380026370018NG.COM.NIBSSPLC.QR0111S0000104133' +
  '5204000053035665802NG5916Indaboski Agency6007Nigeria63041F92';

const code = (over: Partial<QrCodeSummary> = {}): QrCodeSummary => ({
  id: 1,
  subMerchantNo: 'S0000104133',
  reference: 'PP-QR-FIX-1',
  type: 'FIXED',
  codeUrl: REAL_CODE,
  amount: null,
  orderSn: null,
  label: 'Main counter',
  status: 'ACTIVE',
  ...over,
});

describe('is this even a payment code', () => {
  it('accepts a real EMVCo payload', () => {
    expect(isLikelyPaymentQr(REAL_CODE)).toBe(true);
  });

  it('rejects the things a camera actually picks up by accident', () => {
    /*
     * Checked on-device so the customer gets an instant, specific answer instead
     * of spending a network round trip and a slice of the lookup rate limit to be
     * told what was already visible.
     */
    for (const junk of [
      'https://pulsepay.com.ng',
      'WIFI:S=CafeGuest;T=WPA;P=hunter2;;',
      'tel:+2348012345678',
      'BEGIN:VCARD\nFN:John\nEND:VCARD',
      'just some text on a poster',
      '',
      '   ',
      null,
      undefined,
    ]) {
      expect(isLikelyPaymentQr(junk as any)).toBe(false);
    }
  });

  it('rejects a string that starts right but is far too short to be a code', () => {
    expect(isLikelyPaymentQr('000201')).toBe(false);
  });

  it('tolerates surrounding whitespace from a scanner', () => {
    expect(isLikelyPaymentQr(`  ${REAL_CODE}  `)).toBe(true);
  });
});

describe('what is blocking this merchant', () => {
  const eligible = {
    businessApproved: true,
    hasTin: true,
    hasSettlementAccount: true,
    canRegister: true,
  };

  it('returns nothing when everything is in place', () => {
    expect(qrBlocker(eligible)).toBeNull();
  });

  it('asks for business verification first, even when nothing else is present either', () => {
    // The ordering assertion: all three are missing, and the answer is the one
    // that has to happen first — not a list of three.
    const blocker = qrBlocker({
      businessApproved: false,
      hasTin: false,
      hasSettlementAccount: false,
      canRegister: false,
    });
    expect(blocker?.code).toBe('KYB_REQUIRED');
    expect(blocker?.action).toBe('kyb');
  });

  it('sends the customer to support for a missing TIN, not round the KYB loop again', () => {
    /*
     * An approved application with no TIN is a real state, and it is not something
     * the customer can fix by reapplying — the column is nullable and older
     * applications predate anyone asking for one. Only support can add it.
     */
    const blocker = qrBlocker({ ...eligible, hasTin: false });
    expect(blocker?.code).toBe('TIN_REQUIRED');
    expect(blocker?.action).toBe('support');
  });

  it('tells the customer to wait for a settlement account rather than to do something', () => {
    const blocker = qrBlocker({ ...eligible, hasSettlementAccount: false });
    expect(blocker?.code).toBe('SETTLEMENT_ACCOUNT_MISSING');
    expect(blocker?.action).toBe('wait');
  });
});

describe('describing a code in a list', () => {
  it('says the customer enters the amount when none is set', () => {
    // NOT "₦0.00". See note 1 in the header.
    const described = describeQrCode(code({ amount: null }));
    expect(described.subtitle).toBe('Customer enters the amount');
    expect(described.subtitle).not.toContain('0.00');
  });

  it('states the amount when one is baked in', () => {
    expect(describeQrCode(code({ amount: 4500 })).subtitle).toBe('Asks for ₦4,500.00');
  });

  it('falls back to a sensible name and distinguishes a request from a code', () => {
    expect(describeQrCode(code({ label: null })).title).toBe('Payment code');
    const request = describeQrCode(code({ label: null, type: 'DYNAMIC', amount: 100 }));
    expect(request.title).toBe('Payment request');
    expect(request.isRequest).toBe(true);
  });
});

describe('formatting an amount', () => {
  it('renders naira with thousands separators and two decimals', () => {
    expect(formatQrAmount(1000)).toBe('₦1,000.00');
    expect(formatQrAmount(1234567.5)).toBe('₦1,234,567.50');
    expect(formatQrAmount(0.05)).toBe('₦0.05');
  });

  it('renders an em dash rather than a zero for no amount', () => {
    for (const empty of [null, undefined, NaN, Infinity]) {
      expect(formatQrAmount(empty as any)).toBe('—');
    }
  });

  it('does render a genuine zero as zero', () => {
    // Zero is a real figure if something actually says zero; only null means unset.
    expect(formatQrAmount(0)).toBe('₦0.00');
  });
});

describe('interpreting a scan', () => {
  it('offers to pay one of our own merchants', () => {
    const out = interpretDecode({
      payable: 'internal',
      codeId: 7,
      merchantName: 'Indaboski Agency',
      payeeName: 'John Doe',
      amount: 2500,
    });
    expect(out.canPay).toBe(true);
    expect(out.heading).toBe('John Doe');
    expect(out.body).toContain('₦2,500.00');
    expect(out.amountIsFixed).toBe(true);
  });

  it('asks for an amount when the code does not set one', () => {
    const out = interpretDecode({ payable: 'internal', codeId: 7, payeeName: 'John Doe' });
    expect(out.canPay).toBe(true);
    expect(out.amountIsFixed).toBe(false);
    expect(out.body).toMatch(/enter how much/i);
  });

  it('reports a foreign code as unsupported, never as invalid', () => {
    /*
     * The honest branch. There is no 9PSB endpoint that pays a scanned NIBSS code,
     * so this is a working code we cannot settle — and saying "invalid" would send
     * the customer to complain to the merchant.
     */
    const out = interpretDecode({
      payable: 'unsupported',
      reason: 'not_found',
      merchantName: 'Some Other Shop',
      message: 'This is a valid QR code, but PulsePay cannot pay this merchant yet.',
    });
    expect(out.canPay).toBe(false);
    expect(out.body).not.toMatch(/invalid|not a valid|fake|wrong/i);
    expect(out.body).toMatch(/cannot pay this merchant yet/i);
  });

  it('distinguishes a switched-off PulsePay code from an unpayable foreign one', () => {
    const out = interpretDecode({ payable: 'unsupported', reason: 'disabled' });
    expect(out.canPay).toBe(false);
    expect(out.heading).toMatch(/switched off/i);
    // Actionable: the customer should ask the merchant for a new code, which is a
    // different instruction from "we cannot pay this bank".
    expect(out.body).toMatch(/new one/i);
  });

  it('never offers to pay when the server did not say internal', () => {
    // The single property that keeps a Pay button off a code we cannot settle.
    for (const reason of ['not_found', 'ambiguous', 'disabled', undefined]) {
      expect(interpretDecode({ payable: 'unsupported', reason }).canPay).toBe(false);
    }
  });
});
