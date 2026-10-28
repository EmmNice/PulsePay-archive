/**
 * Which logo a payment shows beside who it went to: the bank's logo for a bank transfer, the
 * network or biller's logo for a bill, PulsePay's mark for a PulsePay transfer.
 */
import { ALL_BRANDS, type BillerKind } from './providerBrands';

export type CounterpartyMarkSpec =
  | { kind: 'bank'; name: string; code?: string | null; logoUrl?: string | null }
  | { kind: 'biller'; id: string; billerKind: BillerKind }
  | { kind: 'pulsepay' };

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

/** The logo for a transaction, or null when there is nothing honest to show. */
export function markForTransaction(tx: MarkSource): CounterpartyMarkSpec | null {
  if (tx.counterpartyIsPulsePay) return { kind: 'pulsepay' };
  if (BILL_TYPES.test(String(tx.type ?? ''))) {
    const id = billerIdFromText(tx.displayTitle, tx.note);
    const brand = id ? ALL_BRANDS.find((b) => b.id === id) : undefined;
    return brand ? { kind: 'biller', id: brand.id, billerKind: brand.kind } : null;
  }
  const bank = String(tx.counterpartyBank ?? '').trim();
  if (bank) return { kind: 'bank', name: bank, logoUrl: tx.counterpartyBankLogoUrl ?? null };
  return null;
}
