/*
 * Relative imports, matching the rest of `lib/` — `receiptExport.ts` imports `./receipt` the
 * same way. The `@/` alias is resolved by Metro and by the tsconfig paths but not by the
 * vitest config for modules inside `lib/`, so a `@/lib/...` import here typechecks and then
 * fails to load under test.
 */
import { brandFor } from './providerBrands';
import type { ReceiptRow } from './receipt';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Turning a transaction note into receipt fields.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## Why the receipt looked incomplete
 *
 * A data receipt showed this, as one row:
 *
 *     Note    Data bundle (GLO 1GB · 30 days) for 08012345678
 *
 * Every fact somebody needs is in there, and none of it is usable. Nobody reading a receipt
 * scans a sentence for a phone number — they look for a labelled line. And the one thing a
 * data or airtime receipt is actually FOR is proving which number was topped up, which was
 * the least prominent thing on it.
 *
 * The transactions table stores no structured detail for these purchases: `note` is the only
 * record, built by the purchase routes as a formatted string. So the fields are recovered by
 * parsing it, against the exact formats those routes produce:
 *
 *     Airtime top-up (MTN) for 08012345678
 *     Data bundle (GLO 1.5GB · 30 days) for 08012345678
 *     Electricity Bill (IKEDC) for Meter: 04123456789
 *     DSTV (Compact) for IUC: 7012345678
 *
 * ## Never lose the note
 *
 * If a pattern does not match — a format changed, a note was edited — the raw note is kept as
 * a `Details` row. A parser that silently drops what it cannot read would make the receipt
 * WORSE than the buried sentence it replaced, and it would do so invisibly. Every branch here
 * either produces fields or hands the original text back.
 *
 * The same reasoning as `fin/categorise.ts`, which parses these strings server-side for
 * spending analysis: when the pattern stops matching it reports that it does not know rather
 * than reporting something wrong.
 */

/** The stored network id is `9mobile`; the network is called T2. Show the brand. */
function networkLabel(raw: string): string {
  const trimmed = raw.trim();
  return brandFor(trimmed)?.label ?? trimmed;
}

/** Trailing `for <something>` — the phone number on airtime and data notes. */
const FOR_TAIL = /\bfor\s+(.+?)\s*$/i;

const AIRTIME = /^airtime\s+top-?up\s*\(([^)]+)\)/i;
const DATA = /^data\s+bundle\s*\(\s*([^)]*)\)/i;
const ELECTRICITY = /^electricity\s+bill\s*\(([^)]+)\)\s*for\s+meter:\s*(.+?)\s*$/i;
const CABLE = /^(.{2,24}?)\s*\(([^)]*)\)\s*for\s+IUC:\s*(.+?)\s*$/i;

/**
 * Receipt rows describing WHO or WHAT was paid, derived from the note.
 *
 * Returns an empty array when there is nothing to say, so the caller can spread it without
 * having to check. Never returns a row with an empty value.
 */
export function receiptFieldsFromNote(note: string | null | undefined): ReceiptRow[] {
  const text = String(note ?? '').trim();
  if (!text) return [];

  const rows: ReceiptRow[] = [];
  const push = (label: string, value: string | undefined | null) => {
    const v = String(value ?? '').trim();
    if (v) rows.push({ label, value: v });
  };

  // ── Airtime: `Airtime top-up (MTN) for 08012345678` ────────────────────────
  const airtime = text.match(AIRTIME);
  if (airtime) {
    push('Network', networkLabel(airtime[1]));
    push('Phone number', text.match(FOR_TAIL)?.[1]);
    return rows;
  }

  // ── Data: `Data bundle (GLO 1.5GB · 30 days) for 08012345678` ──────────────
  const data = text.match(DATA);
  if (data) {
    /*
     * Inside the brackets: the network, then the plan. Split on the first run of whitespace
     * so `GLO 1.5GB · 30 days` yields `GLO` and `1.5GB · 30 days` — the plan is kept whole
     * rather than split further, because "1.5GB · 30 days" IS how the customer chose it and
     * breaking it into size and validity would invent a distinction the plan list does not
     * make.
     */
    const inner = data[1].trim();
    const gap = inner.search(/\s/);
    if (gap > 0) {
      push('Network', networkLabel(inner.slice(0, gap)));
      push('Data plan', inner.slice(gap + 1));
    } else {
      push('Network', networkLabel(inner));
    }
    push('Phone number', text.match(FOR_TAIL)?.[1]);
    return rows;
  }

  // ── Electricity: `Electricity Bill (IKEDC) for Meter: 04123456789` ─────────
  const power = text.match(ELECTRICITY);
  if (power) {
    push('Provider', power[1]);
    push('Meter number', power[2]);
    return rows;
  }

  /*
   * ── Cable: `DSTV (Compact) for IUC: 7012345678` ────────────────────────────
   * Checked last. Its provider is the first word with no leading label, so the pattern is
   * anchored on the trailing ` for IUC:` — without that anchor it would match the opening of
   * almost any note, which is the same trap `fin/categorise.ts` records.
   */
  const cable = text.match(CABLE);
  if (cable) {
    push('Provider', cable[1]);
    push('Package', cable[2]);
    push('Smartcard number', cable[3]);
    return rows;
  }

  /*
   * Nothing matched. Hand the note back rather than dropping it: an unparsed note is still
   * the only record of what this payment was for, and losing it would make the receipt worse
   * than the one row it replaced.
   */
  return [{ label: 'Details', value: text }];
}
