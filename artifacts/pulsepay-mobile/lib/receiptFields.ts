/*
 * Relative imports, matching the rest of `lib/` — `receiptExport.ts` imports `./receipt` the
 * same way. The `@/` alias is resolved by Metro and by the tsconfig paths but not by the
 * vitest config for modules inside `lib/`, so a `@/lib/...` import here typechecks and then
 * fails to load under test.
 */
import { brandFor } from './providerBrands';
import type { ReceiptRow } from './receipt';
/*
 * The same cleaner the server applies to a title, mirrored in `subscriptionsLogic` (a self-contained
 * pure module, so this import pulls in no I/O and cannot cycle back to here). Used because the cable
 * note carries the provider's own slug — `DSTV (dstv-padi-n4-400) for IUC: 2222222222` — and the
 * receipt was printing `dstv-padi-n4-400` verbatim in its Package row.
 */
import { sanitizeProductTitle } from './subscriptionsLogic';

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

/**
 * Mask runs of 7+ digits in free text down to their last four, e.g. `(0123456789)` becomes
 * `(•••• 6789)`.
 *
 * Only used on the unparsed "Details" fallback, and only for runs of seven or more digits: a
 * Nigerian account number is ten and a phone is eleven, while a money amount carries commas or a
 * decimal and a short id is left alone. It is deliberately conservative — the parsed branches above
 * handle airtime, data, electricity and cable, so the main string that reaches here is a bank
 * transfer description, which embeds the destination account in parentheses.
 */
function maskAccountRunsInText(text: string): string {
  return text.replace(/\d{7,}/g, (run) => `\u2022\u2022\u2022\u2022 ${run.slice(-4)}`);
}

/** The stored network id is `9mobile`; the network is called T2. Show the brand. */
function networkLabel(raw: string): string {
  const trimmed = raw.trim();
  return brandFor(trimmed)?.label ?? trimmed;
}

/** Trailing `for <something>` — the phone number on airtime and data notes. */
const FOR_TAIL = /\bfor\s+(.+?)\s*$/i;

const AIRTIME = /^airtime\s+top-?up\s*\(([^)]+)\)/i;
const DATA = /^data\s+bundle\s*\(\s*([^)]*)\)/i;
/**
 * `Electricity Bill (IKEDC) for Meter: 04123456789`, and the older shape that has a token welded
 * onto the end of it: `... for Meter: 1111111111111. Token: 26362054405982757802`.
 *
 * The meter group used to be `(.+?)\s*$`, which swallowed everything to the end of the string — so
 * a receipt printed the meter number and the token as ONE value in the Meter number row, with no
 * indication of where the meter stopped. The token is now captured separately and given its own row.
 *
 * The server no longer writes that shape (the token has its own column), but every row already in
 * the ledger has it, and a receipt for a purchase made last month has to keep working.
 */
const ELECTRICITY =
  /^electricity\s+bill\s*\(([^)]+)\)\s*for\s+meter:\s*([\w-]+)\s*\.?\s*(?:token:\s*([\w-]+)\s*)?$/i;
const CABLE = /^(.{2,24}?)\s*\(([^)]*)\)\s*for\s+IUC:\s*(.+?)\s*$/i;

/**
 * Receipt rows describing WHO or WHAT was paid, derived from the note.
 *
 * Returns an empty array when there is nothing to say, so the caller can spread it without
 * having to check. Never returns a row with an empty value.
 */
export function receiptFieldsFromNote(
  note: string | null | undefined,
  /**
   * Structured values the ledger row carries in their own columns, preferred over anything recovered
   * from the note. `meterToken` is populated on new electricity purchases; older rows have it only
   * inside the note, which is why the parser still reads it from there as a fallback.
   */
  opts?: { meterToken?: string | null },
): ReceiptRow[] {
  const text = String(note ?? '').trim();
  const columnToken = String(opts?.meterToken ?? '').trim();
  if (!text) {
    // A token with no note is still worth a row: it is the one value the customer needs.
    return columnToken ? [{ label: 'Token', value: columnToken }] : [];
  }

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
    // The column wins; the note is the fallback for rows written before the column was populated.
    push('Token', columnToken || power[3]);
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
    /*
     * The package, humanised. The note carries the provider's catalogue slug, so this row read
     * `dstv-padi-n4-400` on a real customer receipt. `sanitizeProductTitle` turns that into
     * `DStv Padi`, and returns anything it cannot clean unchanged, so a bouquet named in plain words
     * already is unaffected.
     */
    push('Package', sanitizeProductTitle(cable[2]) || cable[2]);
    push('Smartcard number', cable[3]);
    return rows;
  }

  /*
   * Nothing matched. Hand the note back rather than dropping it — an unparsed note is still the
   * only record of what this payment was for — but with any embedded account-length number masked
   * first. A bank-transfer description is written as `Bank transfer to NAME (0123456789) — rent`, so
   * the raw note carries the full destination account; this receipt is made to be forwarded, and the
   * structured "Destination account" row is already masked, so the copy in the note must be too.
   */
  return [{ label: 'Details', value: maskAccountRunsInText(text) }];
}
