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
/*
 * No masking imports here any more, deliberately.
 *
 * Every number this module emits is one the customer has to check against the real world — a phone
 * number, a meter, a smartcard, a vault name — so all of them print in full. `maskTail` reduced the
 * phone number to its last four, which could not do the job the receipt exists for: every Nigerian
 * network shares the same tail space. `maskDigitRuns` masked the unparsed note, which no longer
 * reaches the customer at all.
 *
 * `customerFacing.ts` still owns both helpers, and `maskAccountsInTransferNote` still masks the
 * transaction detail ROW. See `receiptMaskingPolicy.test.ts` for the surface-by-surface rule.
 */
/*
 * A placeholder token is not a token. Applied to both sources this file reads — the `meter_token`
 * column and the legacy note — because a receipt row reading `Token  0000-0000-0000-0000-0000` is a
 * number the customer will try to type into a meter.
 */
import { displayableMeterToken } from './meterToken';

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

/**
 * `Airtime top-up (MTN) for 08012345678`.
 *
 * The separator is `[-\s]?` rather than `-?` so `top-up`, `topup` AND `top up` all match. The
 * spaced form is not hypothetical: the server's own `sanitizeProductTitle` re-spaces the note into
 * `Airtime Top Up (MTN) for …`, and when a caller passed that tidied string instead of the raw note
 * the pattern silently stopped matching and the receipt lost the phone number entirely. The caller
 * was fixed, and so was this — a formatting difference in the words should not decide whether the
 * customer is told which line was credited.
 */
const AIRTIME = /^airtime\s+top[-\s]?up\s*\(([^)]+)\)/i;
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
 * The four shapes a vault movement is written as:
 *
 *     Deposit to vault: rent
 *     Scheduled vault transfer to rent
 *     Vault withdrawal: rent
 *     Vault matured: rent
 *
 * Parsed for the same reason the bill narrations are: the vault NAME is the only thing in that
 * sentence a customer cannot get from the rest of the screen, and it was reaching them welded
 * into a machine sentence — `Note  Auto-fund to vault: rent` on a real receipt. As a labelled
 * `Vault  rent` row it is the same fact, findable.
 *
 * This matters more now that the unparsed fallback is gone: without a pattern here, removing the
 * note row would take the vault name with it.
 */
const VAULT =
  /^(?:deposit\s+to\s+vault|scheduled\s+vault\s+transfer\s+to|vault\s+withdrawal|vault\s+matured)\s*:?\s*(.+?)\s*$/i;

/**
 * Receipt rows describing WHO or WHAT was paid, derived from the note.
 *
 * Returns an empty array when there is nothing to say, so the caller can spread it without
 * having to check. Never returns a row with an empty value.
 */
/**
 * The bill fields, or `null` when the note is not a bill narration at all.
 *
 * ## Why this exists separately from `receiptFieldsFromNote`
 *
 * That function never returns nothing: an unrecognised note comes back as a single `Details` row,
 * which is right for a receipt (losing the only record of what a payment was for would be worse
 * than printing it awkwardly). But two other surfaces need to know whether the note PARSED:
 *
 *   - the transaction detail screen, which replaces its raw `Note` row with these fields when they
 *     exist and keeps the row — still masked — when they do not;
 *   - the support ticket's attached-transaction block, which shows the fields and nothing when
 *     there are none, because the ticket already states type, amount, status and counterparty.
 *
 * Both used to show the machine narration instead. `Note  Airtime top-up (MTN) for 08012345678`
 * on the detail screen, and on the ticket not even that — the phone number was absent from the
 * one screen a customer opens to complain that the wrong number was credited.
 *
 * Returning `null` rather than an empty array is deliberate: a caller has to decide what to do
 * about "this is not a bill", and `[]` would let it spread the result and silently show nothing.
 */
export function parsedBillFields(
  note: string | null | undefined,
  opts?: { meterToken?: string | null },
): ReceiptRow[] | null {
  const text = String(note ?? '').trim();
  if (!text) return null;
  if (
    !AIRTIME.test(text) &&
    !DATA.test(text) &&
    !ELECTRICITY.test(text) &&
    !CABLE.test(text) &&
    !VAULT.test(text)
  ) {
    return null;
  }
  const rows = receiptFieldsFromNote(text, opts);
  // A matched pattern always yields at least one labelled row; guard anyway rather than
  // returning an empty array that a caller would render as a heading with nothing under it.
  return rows.length > 0 ? rows : null;
}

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
  const columnToken = displayableMeterToken(opts?.meterToken) ?? '';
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
    /*
     * IN FULL, not masked to the last four.
     *
     * It was masked, on the reasoning that a forwarded receipt should not publish the line's
     * owner. That reasoning inverts what this receipt is FOR. Proving which number was topped up
     * is the entire content of an airtime receipt, and `•••• 5678` cannot do it: every Nigerian
     * network shares the same tail space, so 0803…5678 and 0805…5678 mask identically. A customer
     * who fat-fingered one digit of an eleven-digit number gets a receipt that looks correct.
     *
     * It is also not somebody else's secret in the way an account number is. The customer typed
     * this number a moment ago, on purpose, and it is already unmasked on the web receipt — so the
     * two platforms disagreed about the same document.
     *
     * Same treatment as the meter and smartcard numbers below, which were never masked for exactly
     * this reason: a number the customer must check against the real world has to be complete.
     */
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
    // In full, for the same reason as airtime above.
    push('Phone number', text.match(FOR_TAIL)?.[1]);
    return rows;
  }

  // ── Electricity: `Electricity Bill (IKEDC) for Meter: 04123456789` ─────────
  const power = text.match(ELECTRICITY);
  if (power) {
    push('Provider', power[1]);
    push('Meter number', power[2]);
    /*
     * The column wins; the note is the fallback for rows written before the column was populated.
     * Both are filtered — an old note can carry the same all-zero placeholder the column now rejects,
     * and `push` drops the row entirely when nothing usable is left.
     */
    push('Token', columnToken || displayableMeterToken(power[3]));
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

  // ── Vault: `Deposit to vault: rent`, `Vault withdrawal: rent`, and two more ─
  const vault = text.match(VAULT);
  if (vault) {
    push('Vault', vault[1]);
    return rows;
  }

  /*
   * ── NOTHING MATCHED: NOTHING IS PRINTED ───────────────────────────────────
   *
   * No auto-generated narration reaches the customer. This used to return
   * `[{ label: 'Details', value: text }]` under a rule of "never lose the note", on the reasoning
   * that an unparsed note is still the only record of what a payment was for.
   *
   * It is not, and that is why the rule went. Everything the sentence restates is already on the
   * receipt as its own field, in better form:
   *
   *   · WHAT it was            → `title` ("Transfer to Adaeze Okonkwo"), set by
   *                              `receiptFromTransaction`, printed under the amount
   *   · WHO was paid, WHERE    → Destination bank / Destination account / the counterparty name
   *   · WHICH number or vault  → the labelled rows above
   *   · HOW MUCH, WHEN, STATE  → the amount, date, time and status the document leads with
   *
   * So the note was a machine sentence repeating, less legibly, facts the page already carried —
   * `Bank transfer to ADAEZE OKONKWO (0123456789) — rent` beside rows that say exactly that. On a
   * document a customer keeps and forwards, our internal phrasing is not something they should have
   * to read around.
   *
   * The customer's OWN note is untouched and still printed, as `Transfer note` in
   * `receiptFromTransaction`. That one they wrote; this one we generated.
   *
   * The consequence to accept: a transaction type with no pattern here and a note carrying
   * something genuinely unique loses that detail on the receipt. `parsedBillFields` is the place to
   * add a pattern when one appears — which is why `VAULT` was added with this change rather than
   * letting the vault name disappear with the note.
   */
  return [];
}
