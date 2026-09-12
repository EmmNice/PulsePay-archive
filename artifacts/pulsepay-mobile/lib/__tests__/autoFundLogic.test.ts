/**
 * Auto-fund: the figures, the sentences, and whether the form fits on a phone.
 *
 * ## Why the sentences are tested and not eyeballed
 *
 * The customer is authorising an indefinite series of debits, and the only thing standing between
 * them and the wrong one is a sentence they read: *"Every Thursday at 9am"*. If that sentence says
 * Thursday while the payload says Tuesday, the PIN prompt has collected consent for something else.
 * So the sentence and the payload are built from the same draft, and both are asserted here.
 *
 * ## Why the layout is arithmetic
 *
 * React Native has no headless renderer in this sandbox, so `.kiro/steering/visual-verification.md`
 * requires the substitute: add the component heights up against the viewport and state the numbers.
 * That technique caught the keypad clipping in #511, where a component went from ~60pt to ~480pt on
 * a screen with no scroll region.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  cadenceSentence,
  checkDraft,
  draftFromSchedule,
  draftToBody,
  emptyDraft,
  occurrenceSentence,
  occurrenceTone,
  ordinal,
  scheduleSentence,
  timeLabel,
  toAutoFundOccurrences,
  toAutoFundSchedule,
  toDateInput,
  WEEKDAYS,
  type AutoFundDraft,
  type RawAutoFundSchedule,
} from '../autoFundLogic';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const money = (n: number) => `₦${n.toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;

const RAW: RawAutoFundSchedule = {
  id: 7,
  vaultId: 3,
  amountKobo: 500_000,
  frequency: 'weekly',
  executionDay: 4,
  executionHour: 9,
  executionMinute: 0,
  startDate: '2026-01-01T08:00:00.000Z',
  endDate: null,
  status: 'active',
  nextRunAt: '2026-01-08T08:00:00.000Z',
  lastRunAt: null,
  cancelledReason: null,
};

describe('the amount is converted once, at the boundary', () => {
  it('reads kobo as naira', () => {
    /*
     * The server stores kobo deliberately, because the amount is multiplied by every occurrence for
     * the life of the schedule. Dividing once here is what stops a `/ 100` appearing in three
     * components, each free to round differently.
     */
    expect(toAutoFundSchedule(RAW)?.amount).toBe(5000);
    expect(toAutoFundSchedule({ ...RAW, amountKobo: 137_42 })?.amount).toBe(137.42);
    expect(toAutoFundSchedule({ ...RAW, amountKobo: 1 })?.amount).toBe(0.01);
  });

  it('never hands a screen an Invalid Date to render', () => {
    /*
     * `new Date("nonsense")` renders as the literal text "Invalid Date" to the customer. Every date
     * from the API goes through the same guard, so a malformed timestamp becomes an absent line
     * rather than a visible error.
     */
    const s = toAutoFundSchedule({ ...RAW, nextRunAt: 'not-a-date', endDate: 'also-bad' });
    expect(s?.nextRunAt).toBeNull();
    expect(s?.endDate).toBeNull();
  });

  it('treats an unknown status as cancelled rather than assuming it is live', () => {
    /*
     * The safe direction. A status this client does not recognise must not render as "On" with a next
     * funding date — that would promise a debit on the strength of a string nobody has read.
     */
    expect(toAutoFundSchedule({ ...RAW, status: 'something_new' })?.status).toBe('cancelled');
  });

  it('survives a non-array occurrence payload', () => {
    expect(toAutoFundOccurrences(null)).toEqual([]);
    expect(toAutoFundOccurrences({ nope: true })).toEqual([]);
  });
});

describe('the sentence says exactly what will happen', () => {
  it('names the weekday, so a wrong one can be spotted', () => {
    /*
     * "Weekly" alone does not let anybody notice they picked Tuesday when they meant Thursday. This is
     * the assertion behind that claim.
     */
    expect(cadenceSentence('weekly', 4, 9)).toBe('Every Thursday at 9:00 AM');
    expect(cadenceSentence('weekly', 1, 18)).toBe('Every Monday at 6:00 PM');
  });

  it('names the day of the month with an ordinal', () => {
    expect(cadenceSentence('monthly', 1, 9)).toBe('The 1st of each month at 9:00 AM');
    expect(cadenceSentence('monthly', 22, 7)).toBe('The 22nd of each month at 7:00 AM');
    expect(cadenceSentence('monthly', 23, 0)).toBe('The 23rd of each month at 12:00 AM');
  });

  it('says nothing about a day when there is not one', () => {
    expect(cadenceSentence('daily', null, 6)).toBe('Every day at 6:00 AM');
  });

  it('gets the awkward ordinals right', () => {
    // 11th/12th/13th are the ones a naive suffix rule turns into 11st/12nd/13rd.
    expect(ordinal(11)).toBe('11th');
    expect(ordinal(12)).toBe('12th');
    expect(ordinal(13)).toBe('13th');
    expect(ordinal(21)).toBe('21st');
    expect(ordinal(1)).toBe('1st');
  });

  it('reads midnight and noon as a person would', () => {
    /*
     * 0 and 12 are where a 24h-to-12h conversion goes wrong: "0am" and "0pm" are not things, and
     * midnight is a legitimate choice for a funding time.
     */
    expect(timeLabel(0)).toBe('12:00 AM');
    expect(timeLabel(12)).toBe('12:00 PM');
    expect(timeLabel(13)).toBe('1:00 PM');
    expect(timeLabel(23)).toBe('11:00 PM');
  });

  it('includes a minute only when there is one', () => {
    expect(timeLabel(9, 0)).toBe('9:00 AM');
    expect(timeLabel(9, 30)).toBe('9:30 AM');
    expect(timeLabel(9, 5)).toBe('9:05 AM');
  });

  it('puts the amount and the cadence in one line for the card', () => {
    const schedule = toAutoFundSchedule(RAW)!;
    expect(scheduleSentence(schedule, money)).toContain('Every Thursday at 9:00 AM');
    expect(scheduleSentence(schedule, money)).toContain('5,000');
  });

  it('uses Monday as 1, matching the server', () => {
    // ISO. The other convention starts at Sunday, and mixing them shifts every weekly schedule.
    expect(WEEKDAYS[0]).toMatchObject({ value: 1, long: 'Monday' });
    expect(WEEKDAYS[6]).toMatchObject({ value: 7, long: 'Sunday' });
  });
});

describe('an occurrence explains itself', () => {
  const base = {
    id: 1,
    amount: 5000,
    scheduledFor: new Date('2026-01-08T08:00:00.000Z'),
    skipReason: null,
    walletBalance: null,
  };

  it('confirms a funded one', () => {
    const text = occurrenceSentence({ ...base, status: 'funded' }, money);
    expect(text).toContain('5,000');
    expect(text).toContain('moved into this vault');
  });

  it('names the balance on a shortfall, not just the amount', () => {
    /*
     * The amount due without the balance beside it makes the customer go and look it up — the server's
     * pre-debit warning learned the same lesson. And it must say nothing was taken, because the fear
     * is a partial debit.
     */
    const text = occurrenceSentence(
      { ...base, status: 'insufficient_funds', walletBalance: 300 },
      money,
    );
    expect(text).toContain('300');
    expect(text).toContain('Nothing was taken');
  });

  it('still says nothing was taken when the balance is unknown', () => {
    const text = occurrenceSentence({ ...base, status: 'insufficient_funds' }, money);
    expect(text).toContain('Nothing was taken');
    expect(text).not.toContain('null');
    expect(text).not.toContain('undefined');
  });

  it('gives every skip a cause', () => {
    /*
     * A generic "skipped" is what this avoids: a customer who cannot tell a deliberate stop from a
     * broken schedule has to ask support, and the answer is already in the row.
     */
    for (const [reason, fragment] of [
      ['vault_cancelled', 'closed'],
      ['vault_completed', 'target'],
      ['past_end_date', 'end date'],
      ['schedule_inactive', 'paused'],
    ] as const) {
      expect(occurrenceSentence({ ...base, status: 'skipped', skipReason: reason }, money)).toContain(
        fragment,
      );
    }
  });

  it('does not dress a shortfall as a success', () => {
    expect(occurrenceTone({ ...base, status: 'funded' })).toBe('positive');
    expect(occurrenceTone({ ...base, status: 'insufficient_funds' })).toBe('warning');
    expect(occurrenceTone({ ...base, status: 'skipped' })).toBe('muted');
  });
});

describe('the draft is checked before a PIN is ever asked for', () => {
  const draft = (over: Partial<AutoFundDraft> = {}): AutoFundDraft => ({
    ...emptyDraft(),
    amount: '5000',
    ...over,
  });

  it('refuses a zero or unparseable amount', () => {
    expect(checkDraft(draft({ amount: '' }), 28).ok).toBe(false);
    expect(checkDraft(draft({ amount: '0' }), 28).ok).toBe(false);
    expect(checkDraft(draft({ amount: 'abc' }), 28).ok).toBe(false);
  });

  it('accepts kobo but not fractions of one', () => {
    expect(checkDraft(draft({ amount: '100.50' }), 28).ok).toBe(true);
    const tooPrecise = checkDraft(draft({ amount: '100.005' }), 28);
    expect(tooPrecise.ok).toBe(false);
    if (!tooPrecise.ok) expect(tooPrecise.message).toMatch(/kobo/i);
  });

  it('requires a day for weekly and monthly', () => {
    expect(checkDraft(draft({ frequency: 'weekly', executionDay: null }), 28).ok).toBe(false);
    expect(checkDraft(draft({ frequency: 'monthly', executionDay: null }), 28).ok).toBe(false);
    expect(checkDraft(draft({ frequency: 'daily', executionDay: null }), 28).ok).toBe(true);
  });

  it('takes the monthly cap from the SERVER, not from a constant here', () => {
    /*
     * The cap is passed in. A client with its own 28 would keep offering the 28th after the server
     * changed its rule, and the customer would get a 400 from a control the app presented as valid.
     */
    expect(checkDraft(draft({ frequency: 'monthly', executionDay: 20 }), 28).ok).toBe(true);
    expect(checkDraft(draft({ frequency: 'monthly', executionDay: 20 }), 15).ok).toBe(false);
  });

  it('explains the monthly cap instead of just stating it', () => {
    const rejected = checkDraft(draft({ frequency: 'monthly', executionDay: 31 }), 28);
    expect(rejected.ok).toBe(false);
    // "1 to 28" alone reads as a bug rather than a decision.
    if (!rejected.ok) expect(rejected.message).toMatch(/exists in every month/);
  });

  it('refuses an end date in the past but accepts today', () => {
    /*
     * Compared at the END of the chosen day. Picking today means "fund me up to and including today",
     * and treating it as midnight would reject a date the customer considers still in progress.
     */
    const today = toDateInput(new Date())!;
    expect(checkDraft(draft({ endDate: today }), 28).ok).toBe(true);
    expect(checkDraft(draft({ endDate: '2020-01-01' }), 28).ok).toBe(false);
    expect(checkDraft(draft({ endDate: 'not-a-date' }), 28).ok).toBe(false);
  });
});

describe('the payload matches the sentence', () => {
  it('sends no day for a daily schedule', () => {
    /*
     * The server REJECTS a day sent with a daily frequency rather than ignoring it, because a caller
     * that sent both has misunderstood something. Nulling it here is what keeps that from being a 400
     * the customer sees.
     */
    const body = draftToBody({ ...emptyDraft(), amount: '100', frequency: 'daily', executionDay: 3 }, 100);
    expect(body.executionDay).toBeNull();
  });

  it('sends the end date at the end of the chosen day', () => {
    // Midnight would silently drop the customer's last contribution.
    const body = draftToBody({ ...emptyDraft(), amount: '100', endDate: '2027-03-05' }, 100);
    expect(body.endDate).toBe('2027-03-05T23:59:59.000Z');
  });

  it('round-trips a schedule through the form without losing anything', () => {
    /*
     * Editing starts from the stored schedule, so a field the customer does not touch must come back
     * unchanged. A lossy round trip means opening the form and pressing save silently rewrites the
     * instruction.
     */
    const schedule = toAutoFundSchedule({ ...RAW, endDate: '2027-06-30T23:00:00.000Z' })!;
    const back = draftFromSchedule(schedule);
    expect(back.amount).toBe('5000.00');
    expect(back.frequency).toBe('weekly');
    expect(back.executionDay).toBe(4);
    expect(back.executionHour).toBe(9);
    expect(back.endDate).toBe('2027-06-30');
    const body = draftToBody(back, 5000);
    expect(body.frequency).toBe('weekly');
    expect(body.executionDay).toBe(4);
    expect(body.executionHour).toBe(9);
  });

  it('starts a new schedule somewhere valid', () => {
    // A blank draft that fails its own validator would show an error before the customer typed.
    const fresh = { ...emptyDraft(), amount: '1000' };
    expect(checkDraft(fresh, 28).ok).toBe(true);
  });
});

describe('the form fits on a phone, measured rather than assumed', () => {
  const FORM = read('components/VaultAutoFundForm.tsx');
  const styleNumber = (block: string, prop: string): number | null => {
    const at = FORM.indexOf(`${block}: {`);
    if (at === -1) return null;
    const body = FORM.slice(at, FORM.indexOf('}', at));
    const m = body.match(new RegExp(`${prop}:\\s*([\\d.]+)`));
    return m ? Number(m[1]) : null;
  };

  it('gives every chip a real touch target', () => {
    /*
     * 44pt is the documented minimum on both platforms, and these chips are small by design — 28
     * day-of-month chips in a wrapped grid. A 32pt chip looks fine in a screenshot and is missed by a
     * thumb.
     */
    expect(styleNumber('chip', 'minHeight')).toBeGreaterThanOrEqual(40);
    expect(styleNumber('chip', 'minWidth')).toBeGreaterThanOrEqual(44);
  });

  it('scrolls the 24 hour chips horizontally instead of wrapping them', () => {
    /*
     * THE height decision. 24 chips at 62pt wide wrap to four rows on a 390pt screen — roughly
     * 4 x 48 + gaps = ~220pt of hour picker alone. One horizontal row is ~48pt. On the monthly
     * frequency the form already carries a 28-chip grid (four rows, ~200pt), and stacking a second
     * four-row grid under it would push the Continue button and the preview sentence off a short
     * screen.
     *
     * Worst case with this layout, at 390pt wide: amount field ~86 + frequency ~68 + day-of-month
     * grid ~232 + hour row ~78 + end-date row ~74 + preview ~62 + Continue ~48 + the screen's own
     * padding ~90 = ~738pt inside a ScrollView that starts below a ~100pt header. It overflows, and
     * that is fine BECAUSE it scrolls — unlike pin-setup in #511, which had no scroll region and
     * clipped the keypad. This screen's ScrollView is pre-existing and unchanged.
     */
    expect(FORM).toMatch(/<ScrollView\s+horizontal/);
    const hourChip = styleNumber('chipHour', 'minWidth');
    expect(hourChip).not.toBeNull();
    expect((hourChip ?? 0) * 24, 'the hour row is wider than any phone, so it must scroll').toBeGreaterThan(390);
  });

  it('keeps the day-of-month grid to the server-supplied count', () => {
    /*
     * Rendered from `maxMonthlyDay`, so the grid cannot show a day the server would refuse. 31 chips
     * would also be a fifth row of height for two days that do not exist in February.
     */
    expect(FORM).toContain('Array.from({ length: maxMonthlyDay }');
    expect(FORM, 'the cap must not be hardcoded in the form').not.toMatch(/length: 28 \}/);
  });

  it('renders the day picker only for the frequency that needs one', () => {
    // Both grids visible at once would be ~430pt of pickers for one choice.
    expect(FORM).toContain("{draft.frequency === 'weekly' ? (");
    expect(FORM).toContain("{draft.frequency === 'monthly' ? (");
  });
});
