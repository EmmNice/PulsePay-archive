/**
 * Which logo a payment shows beside who it went to: the bank's logo for a bank transfer, the
 * network or biller's logo for a bill, PulsePay's mark for a PulsePay transfer.
 */
import { ALL_BRANDS, type BillerKind } from './providerBrands';

export type CounterpartyMarkSpec =
  | { kind: 'bank'; name: string; code?: string | null; logoUrl?: string | null }
  | { kind: 'biller'; id: string; billerKind: BillerKind }
  | { kind: 'pulsepay' }
  | { kind: 'card'; network: CardNetwork | null; currency?: 'NGN' | 'USD' | null };

export type CardNetwork = 'VERVE' | 'MASTERCARD' | 'VISA';

/** Words people and providers use for each biller, matched against a bill's description. */
const BILLER_WORDS: ReadonlyArray<{ id: string; words: RegExp }> = [
  { id: 'MTN', words: /\bmtn\b/i },
  { id: 'Airtel', words: /\bairtel\b/i },
  { id: 'Glo', words: /\bglo(bacom)?\b/i },
  { id: '9mobile', words: /\b(9mobile|etisalat|t2)\b/i },
  { id: 'DSTV', words: /\bdstv\b/i },
  { id: 'GOTV', words: /\bgotv\b/i },
  { id: 'Startimes', words: /\bstar ?times\b/i },
  { id: 'Smile', words: /\bsmile\b/i },
  { id: 'Spectranet', words: /\bspectranet\b/i },
  { id: 'IKEJA', words: /\bikeja\b/i },
  { id: 'EKO', words: /\beko\b/i },
  { id: 'AEDC', words: /\b(aedc|abuja electric)/i },
  { id: 'PHED', words: /\b(phed|port harcourt electric)/i },
  { id: 'KANO', words: /\b(kedco|kano electric)/i },
  { id: 'ENUGU', words: /\b(eedc|enugu electric)/i },
  { id: 'IBEDC', words: /\b(ibedc|ibadan electric)/i },
  { id: 'BEDC', words: /\b(bedc|benin electric)/i },
];

/** The biller a bill's description names ("Data bundle (Glo 35 MB) for 0915…" → Glo), or null. */
export function billerIdFromText(...texts: Array<string | null | undefined>): string | null {
  const text = texts.filter(Boolean).join(' ');
  if (!text) return null;
  return BILLER_WORDS.find((b) => b.words.test(text))?.id ?? null;
}

export interface MarkSource {
  type?: string | null;
  note?: string | null;
  displayTitle?: string | null;
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyBankLogoUrl?: string | null;
  counterpartyIsPulsePay?: boolean | null;
}

const BILL_TYPES = /airtime|data|electric|cable|broadband|bill/i;
const CARD_TYPES = /card/i;
const REFUND_TYPES = /refund|reversal|chargeback/i;

/** Which card a card row is about ("USD card issuance fee" → USD), so its network can be looked up. */
export function cardCurrencyFromText(...texts: Array<string | null | undefined>): 'NGN' | 'USD' | null {
  const text = texts.filter(Boolean).join(' ');
  if (/\b(usd|dollar)\b|\$/i.test(text)) return 'USD';
  if (/\b(ngn|naira)\b|₦/i.test(text)) return 'NGN';
  return null;
}

/** The card scheme a card row names ("USD card issuance fee ($3) · Mastercard" → MASTERCARD). */
export function cardNetworkFromText(...texts: Array<string | null | undefined>): CardNetwork | null {
  const text = texts.filter(Boolean).join(' ');
  if (/\bverve\b/i.test(text)) return 'VERVE';
  if (/\bmaster ?card\b/i.test(text)) return 'MASTERCARD';
  if (/\bvisa\b/i.test(text)) return 'VISA';
  // A naira card is always Verve.
  if (/\b(ngn|naira) card\b/i.test(text)) return 'VERVE';
  return null;
}

/** The logo for a transaction, or null when there is nothing honest to show. */
export function markForTransaction(tx: MarkSource): CounterpartyMarkSpec | null {
  if (tx.counterpartyIsPulsePay) return { kind: 'pulsepay' };
  if (BILL_TYPES.test(String(tx.type ?? ''))) {
    const id = billerIdFromText(tx.displayTitle, tx.note);
    const brand = id ? ALL_BRANDS.find((b) => b.id === id) : undefined;
    if (brand) return { kind: 'biller', id: brand.id, billerKind: brand.kind };
    // A refund that does not name its biller was paid back by PulsePay, so it wears our mark
    // rather than an empty space.
    return REFUND_TYPES.test(String(tx.type ?? '')) ? { kind: 'pulsepay' } : null;
  }
  if (CARD_TYPES.test(String(tx.type ?? '')) && !tx.counterpartyBank) {
    return {
      kind: 'card',
      network: cardNetworkFromText(tx.displayTitle, tx.note),
      currency: cardCurrencyFromText(tx.displayTitle, tx.note),
    };
  }
  const bank = String(tx.counterpartyBank ?? '').trim();
  if (!bank && REFUND_TYPES.test(String(tx.type ?? ''))) return { kind: 'pulsepay' };
  if (bank) return { kind: 'bank', name: bank, logoUrl: tx.counterpartyBankLogoUrl ?? null };
  return null;
}
