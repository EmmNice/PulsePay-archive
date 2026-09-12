/**
 * The card transaction ticket, as a customer reads it.
 *
 * Everything here came from one reported screenshot of `app/card-detail.tsx`'s transaction detail:
 *
 *   1. **"Processed by: swerv".** The customer banks with PulsePay. Who PulsePay banks with is not
 *      their business — it is a name nobody at PulsePay support would expect them to know, and
 *      printing it hands them somebody else to blame and somebody else to chase. This is the
 *      assertion this file exists for; the rest is the same screenshot's other faults.
 *   2. The inflow amount was coral while its own direction icon was green.
 *   3. "Successful", the date and the reference all ran off the right edge of the card, and the
 *      reference's copy icon was half cut off.
 *   4. The date read "11 September 2026" and the time read "17:28".
 *   5. `Type: CREDIT` — a raw database enum, on a customer's receipt.
 *
 * ## Why source text rather than a render
 *
 * This package's Vitest setup cannot parse `react-native`'s Flow entry point, so a screen cannot be
 * imported. Same technique, and the same reason, as `cardTransactionDetail.test.ts` and
 * `launchWiring.test.ts` — which is also why comments are stripped before every match: the fix is
 * explained in prose directly above the code, and a scan that kept comments would find the defect
 * in its own obituary.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { formatReadableDate, formatReadableTime } from '../displayFormatters';

const MOBILE = path.resolve(__dirname, '..', '..');

const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8').replace(/\r\n/g, '\n');

/** Comments stripped, so an assertion cannot pass — or fail — against the prose explaining it. */
const codeOnly = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');

const SCREEN = codeOnly(read('app/card-detail.tsx'));

/** Just the transaction ticket, so a match elsewhere in a 3,300-line file cannot satisfy these. */
const TICKET = SCREEN.slice(
  SCREEN.indexOf('function CardTransactionDetail'),
  SCREEN.indexOf('function RevealRow'),
);

describe('the ticket never names the card provider', () => {
  it('found the ticket at all', () => {
    // A slice that silently came back empty would make every assertion below pass forever.
    expect(TICKET.length).toBeGreaterThan(500);
  });

  it('renders no "Processed by" row', () => {
    /*
     * The reported string, and the label is asserted separately from the field below because
     * either one alone could come back: a row reading "Processed by — Verve" would name no
     * provider variable and still be the same defect.
     */
    expect(SCREEN).not.toContain('Processed by');
    expect(SCREEN).not.toMatch(/label="Processed/i);
  });

  it('reads `providerName` nowhere in the screen', () => {
    /*
     * Not scoped to the ticket. The field is the ISSUER NAMESPACE — it exists so that a provider
     * reference, which is only unique within an issuer, can identify a transaction exactly and be
     * deduped. That is a correct reason to keep it on the type and no reason at all to draw it, so
     * the rule is that this screen never touches it, anywhere.
     */
    expect(SCREEN).not.toContain('providerName');
  });

  it('keeps the field on the type, because identity and dedupe need it', () => {
    /*
     * The other half of the rule, and the reason this is not simply "delete the column". Asserting
     * it is PRESENT stops a future reader from reading the assertion above as "remove the field"
     * and breaking transaction identity to satisfy a copy rule.
     */
    expect(read('lib/cardMerchants.ts')).toContain('providerName?: string | null;');
  });

  it('still shows the reference, which is the row a customer actually needs', () => {
    /*
     * "Processed by" and the reference are not the same thing, and removing the first must not be
     * satisfied by removing the second. The reference is quoted back to support during a dispute
     * and is the whole reason the row was made openable.
     */
    expect(TICKET).toMatch(/label="Reference"[^/]*copyable/s);
  });
});

describe('an inflow amount is the money-in green, not coral', () => {
  it('colours both the hero amount and the list row with `credit`', () => {
    /*
     * Two call sites, and they must agree: the ticket's hero figure and the row it was opened from.
     * `colors.primary` is coral — the colour of every button on the screen — so an inflow amount
     * read as tappable, and sat beside a green direction icon stating the same fact.
     *
     * `app/card-detail.tsx` is allowlisted for `colors.credit` in `successIsBrandCoral.test.ts`
     * for precisely this ("incoming vs outgoing card activity amounts"), so this is not a new
     * exception to the palette rule — it is that exception finally being used.
     */
    const coloured = [...SCREEN.matchAll(/incoming\s*\?\s*colors\.(\w+)\s*:\s*colors\.(\w+)/g)];
    expect(coloured.length, 'expected the hero amount and the list row').toBe(2);
    for (const [, incoming, outgoing] of coloured) {
      expect(incoming).toBe('credit');
      // Outgoing stays neutral. A second colour here would be a debit/credit colour pair.
      expect(outgoing).toBe('foreground');
    }
  });

  it('leaves an unsettled amount muted, whichever way it points', () => {
    // A pending charge must not be coloured as though it had landed.
    expect((SCREEN.match(/!settled\s*\n?\s*\?\s*colors\.mutedForeground/g) ?? []).length).toBe(2);
  });
});

describe('a long value stays inside the card', () => {
  /*
   * `revealRow` is `space-between`, which distributes FREE space. With no flex constraint on either
   * child both were laid out at full intrinsic width, so a long value — the reference — overflowed
   * the card instead of shrinking, and took the copy button with it.
   */
  const styles = SCREEN.slice(SCREEN.indexOf('const styles = StyleSheet.create('));

  const block = (name: string): string => {
    const at = styles.indexOf(`${name}: {`);
    expect(at, `no ${name} style`).toBeGreaterThan(-1);
    return styles.slice(at, styles.indexOf('}', at));
  };

  it('never lets the label shrink', () => {
    // Otherwise "Reference" becomes "Refere…" and the row stops saying what it is.
    expect(block('revealLabel')).toContain('flexShrink: 0');
  });

  it('gives the value block the remaining width, and lets it be narrower than its content', () => {
    const wrap = block('revealValueWrap');
    expect(wrap).toContain('flex: 1');
    // Without `minWidth: 0` a flex child refuses to go below its intrinsic size, so `flex: 1`
    // alone does not prevent the overflow.
    expect(wrap).toContain('minWidth: 0');
    // A short value must still sit hard right, which is what space-between was doing before.
    expect(wrap).toContain("justifyContent: 'flex-end'");
  });

  it('makes the text the thing that gives way, right-aligned', () => {
    const value = block('revealValue');
    expect(value).toContain('flexShrink: 1');
    expect(value).toContain("textAlign: 'right'");
  });

  it('does not shrink the type to hide the overflow', () => {
    /*
     * The tempting fix, and the wrong one: it would make the reference harder to read on the row
     * whose entire purpose is being read accurately and quoted to support.
     */
    expect(block('revealValue')).toContain('fontSize: 15');
  });

  it('keeps the copy button fully visible and tappable', () => {
    expect(block('revealCopy')).toContain('flexShrink: 0');
    expect(SCREEN).toContain('style={styles.revealCopy}');
  });

  it('does not truncate the value to one line', () => {
    /*
     * Wrapping is the intended behaviour. A truncated provider reference cannot be quoted, which
     * makes it worse than a two-line row.
     */
    const at = SCREEN.indexOf('styles.revealValue');
    const element = SCREEN.slice(SCREEN.lastIndexOf('<', at), SCREEN.indexOf('>', at));
    expect(element).not.toContain('numberOfLines');
  });
});

describe('the date and the time read the way the rest of the product does', () => {
  it('uses the shared readable-date formatter rather than a local one', () => {
    // "11 September 2026" → "11 Sep 2026", which is what every Vault date already says.
    expect(TICKET).toContain('formatReadableDate(when)');
    expect(TICKET).not.toContain("month: 'long'");
    expect(TICKET).not.toContain('toLocaleDateString');
  });

  it('renders the time on a 12-hour clock with a meridiem', () => {
    // It read "17:28". Nothing else customer-facing here uses a 24-hour clock.
    expect(TICKET).toContain('formatReadableTime(when)');
    expect(TICKET).not.toContain('toLocaleTimeString');
  });

  it('takes both from one module, so they cannot resolve in different timezones', () => {
    /*
     * The load-bearing part of using the shared formatters. The two rows describe the same instant;
     * resolving them in different zones could put a charge made near midnight on one day and one
     * clock reading that disagrees with it.
     */
    expect(SCREEN).toMatch(
      /import \{ formatReadableDate, formatReadableTime \} from '@\/lib\/displayFormatters'/,
    );
  });
});

describe('no raw database enum reaches the ticket', () => {
  it('has no Type row', () => {
    /*
     * It rendered `tx.type`, so a top-up ticket said `Type: CREDIT`. Removed rather than
     * humanised: the title ("Card Top-Up") and the signed amount with its direction icon already
     * say what it was, and a third statement of one fact costs the customer a line to read.
     */
    expect(TICKET).not.toMatch(/label="Type"/);
    expect(TICKET).not.toContain('value={tx.type}');
  });

  it('still derives direction from `type`, which is what it is actually for', () => {
    // The field is untouched and load-bearing — it picks the sign and the colour.
    expect(TICKET).toContain("tx.type === 'CREDIT' || tx.status === 'REVERSED'");
  });

  it('keeps Status spelled out rather than colour-coded alone', () => {
    // Colour is not available to every customer and is lost in the screenshot these arrive as.
    expect(TICKET).toMatch(/label="Status"\s+value=\{settled \? 'Successful' : tx\.status\}/);
  });
});


/* ── The formatter the Time row now uses ─────────────────────────────────────── */

describe('formatReadableTime', () => {
  /*
   * Imported and called, not read as text: this one is a pure function, so the real behaviour is
   * available and asserting the string it produces is strictly stronger than asserting the call.
   */
  it('renders the reported instant as the reported customer-facing time', () => {
    // 17:28 Lagos (UTC+1) — the exact value in the screenshot, and what it should have said.
    expect(formatReadableTime('2026-09-11T16:28:00Z')).toBe('5:28 PM');
  });

  it('resolves the instant in Africa/Lagos, like formatReadableDate', () => {
    /*
     * The pair that matters. 23:30 UTC on the 11th is 00:30 on the 12th in Lagos, so a formatter
     * running on UTC would put this row's date and time a day apart.
     */
    const instant = '2026-09-11T23:30:00Z';
    expect(formatReadableTime(instant)).toBe('12:30 AM');
    expect(formatReadableDate(instant)).toBe('12 Sep 2026');
  });

  it('writes midnight and noon as 12, not as 0 or 24', () => {
    expect(formatReadableTime('2026-09-11T23:00:00Z')).toBe('12:00 AM');
    expect(formatReadableTime('2026-09-11T11:00:00Z')).toBe('12:00 PM');
  });

  it('pads the minutes', () => {
    // "5:8 PM" would be the obvious defect of building this from parts.
    expect(formatReadableTime('2026-09-11T16:08:00Z')).toBe('5:08 PM');
  });

  it('separates the meridiem with an ordinary space, matching the Vault schedule copy', () => {
    /*
     * Recent ICU builds emit U+202F (a narrow no-break space) before the meridiem when asked for
     * `hour12: true`, and older Hermes builds emit a lowercase "pm". Either would make this ticket
     * disagree with `timeLabel`'s "1:00 PM" on some devices and not others — which is why the
     * meridiem is computed here rather than taken from Intl.
     */
    expect(formatReadableTime('2026-09-11T16:28:00Z')).toMatch(/^\d{1,2}:\d{2} (AM|PM)$/);
  });

  it('returns empty for nothing and for an unparseable value, never "Invalid Date"', () => {
    // The ticket renders "—" for an empty value, which is the honest answer for a row with no
    // timestamp. "Invalid Date" on a receipt is not.
    for (const bad of [null, undefined, '', 'not a date', new Date(NaN)]) {
      expect(formatReadableTime(bad as any), String(bad)).toBe('');
    }
  });

  it('accepts a Date as well as a string, because the screen passes a Date', () => {
    expect(formatReadableTime(new Date('2026-09-11T16:28:00Z'))).toBe('5:28 PM');
  });
});
