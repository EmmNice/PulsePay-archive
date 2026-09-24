import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { formatReadableDate, formatReadableTime } from '../displayFormatters';

const MOBILE = path.resolve(__dirname, '..', '..');

const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8').replace(/\r\n/g, '\n');

const codeOnly = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');

const SCREEN = codeOnly(read('app/card-detail.tsx'));

const TICKET = SCREEN.slice(
  SCREEN.indexOf('function CardTransactionDetail'),
  SCREEN.indexOf('function RevealRow'),
);

describe('the ticket never names the card provider', () => {
  it('found the ticket at all', () => {
    expect(TICKET.length).toBeGreaterThan(500);
  });

  it('renders no "Processed by" row', () => {
    expect(SCREEN).not.toContain('Processed by');
    expect(SCREEN).not.toMatch(/label="Processed/i);
  });

  it('reads `providerName` nowhere in the screen', () => {
    expect(SCREEN).not.toContain('providerName');
  });

  it('keeps the field on the type, because identity and dedupe need it', () => {
    expect(read('lib/cardMerchants.ts')).toContain('providerName?: string | null;');
  });

  it('still shows the reference, which is the row a customer actually needs', () => {
    expect(TICKET).toMatch(/label="Reference"[^/]*copyable/s);
  });
});

describe('an inflow amount is the money-in green, not coral', () => {
  it('colours both the hero amount and the list row with `credit`', () => {
    const coloured = [...SCREEN.matchAll(/incoming\s*\?\s*colors\.(\w+)\s*:\s*colors\.(\w+)/g)];
    expect(coloured.length, 'expected the hero amount and the list row').toBe(2);
    for (const [, incoming, outgoing] of coloured) {
      expect(incoming).toBe('credit');
      expect(outgoing).toBe('foreground');
    }
  });

  it('leaves an unsettled amount muted, whichever way it points', () => {
    expect((SCREEN.match(/!settled\s*\n?\s*\?\s*colors\.mutedForeground/g) ?? []).length).toBe(2);
  });
});

describe('a long value stays inside the card', () => {
  const styles = SCREEN.slice(SCREEN.indexOf('const styles = StyleSheet.create('));

  const block = (name: string): string => {
    const at = styles.indexOf(`${name}: {`);
    expect(at, `no ${name} style`).toBeGreaterThan(-1);
    return styles.slice(at, styles.indexOf('}', at));
  };

  it('never lets the label shrink', () => {
    expect(block('revealLabel')).toContain('flexShrink: 0');
  });

  it('gives the value block the remaining width, and lets it be narrower than its content', () => {
    const wrap = block('revealValueWrap');
    expect(wrap).toContain('flex: 1');
    expect(wrap).toContain('minWidth: 0');
    expect(wrap).toContain("justifyContent: 'flex-end'");
  });

  it('makes the text the thing that gives way, right-aligned', () => {
    const value = block('revealValue');
    expect(value).toContain('flexShrink: 1');
    expect(value).toContain("textAlign: 'right'");
  });

  it('does not shrink the type to hide the overflow', () => {
    expect(block('revealValue')).toContain('fontSize: 15');
  });

  it('keeps the copy button fully visible and tappable', () => {
    expect(block('revealCopy')).toContain('flexShrink: 0');
    expect(SCREEN).toContain('style={styles.revealCopy}');
  });

  it('does not truncate the value to one line', () => {
    const at = SCREEN.indexOf('styles.revealValue');
    const element = SCREEN.slice(SCREEN.lastIndexOf('<', at), SCREEN.indexOf('>', at));
    expect(element).not.toContain('numberOfLines');
  });
});

describe('the date and the time read the way the rest of the product does', () => {
  it('uses the shared readable-date formatter rather than a local one', () => {
    expect(TICKET).toContain('formatReadableDate(when)');
    expect(TICKET).not.toContain("month: 'long'");
    expect(TICKET).not.toContain('toLocaleDateString');
  });

  it('renders the time on a 12-hour clock with a meridiem', () => {
    expect(TICKET).toContain('formatReadableTime(when)');
    expect(TICKET).not.toContain('toLocaleTimeString');
  });

  it('takes both from one module, so they cannot resolve in different timezones', () => {
    expect(SCREEN).toMatch(
      /import \{ formatReadableDate, formatReadableTime \} from '@\/lib\/displayFormatters'/,
    );
  });
});

describe('no raw database enum reaches the ticket', () => {
  it('has no Type row', () => {
    expect(TICKET).not.toMatch(/label="Type"/);
    expect(TICKET).not.toContain('value={tx.type}');
  });

  it('still derives direction from `type`, which is what it is actually for', () => {
    expect(TICKET).toContain("tx.type === 'CREDIT' || tx.status === 'REVERSED'");
  });

  it('keeps Status spelled out rather than colour-coded alone', () => {
    expect(TICKET).toMatch(/label="Status"\s+value=\{settled \? 'Successful' : tx\.status\}/);
  });
});

describe('formatReadableTime', () => {
  it('renders the reported instant as the reported customer-facing time', () => {
    expect(formatReadableTime('2026-09-11T16:28:00Z')).toBe('5:28 PM');
  });

  it('resolves the instant in Africa/Lagos, like formatReadableDate', () => {
    const instant = '2026-09-11T23:30:00Z';
    expect(formatReadableTime(instant)).toBe('12:30 AM');
    expect(formatReadableDate(instant)).toBe('12 Sep 2026');
  });

  it('writes midnight and noon as 12, not as 0 or 24', () => {
    expect(formatReadableTime('2026-09-11T23:00:00Z')).toBe('12:00 AM');
    expect(formatReadableTime('2026-09-11T11:00:00Z')).toBe('12:00 PM');
  });

  it('pads the minutes', () => {
    expect(formatReadableTime('2026-09-11T16:08:00Z')).toBe('5:08 PM');
  });

  it('separates the meridiem with an ordinary space, matching the Vault schedule copy', () => {
    expect(formatReadableTime('2026-09-11T16:28:00Z')).toMatch(/^\d{1,2}:\d{2} (AM|PM)$/);
  });

  it('returns empty for nothing and for an unparseable value, never "Invalid Date"', () => {
    for (const bad of [null, undefined, '', 'not a date', new Date(NaN)]) {
      expect(formatReadableTime(bad as any), String(bad)).toBe('');
    }
  });

  it('accepts a Date as well as a string, because the screen passes a Date', () => {
    expect(formatReadableTime(new Date('2026-09-11T16:28:00Z'))).toBe('5:28 PM');
  });
});
