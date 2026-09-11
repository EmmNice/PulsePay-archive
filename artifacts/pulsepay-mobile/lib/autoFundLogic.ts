/**
 * Auto-fund: the copy and the shapes, kept out of the screen so both can be tested.
 *
 * ## Why this is a module and not inline JSX
 *
 * Two of the three things here are decisions the customer reads and acts on — what a schedule says
 * it will do, and why an occurrence moved no money. Both were wrong once in this app's history when
 * they lived inside a component: `toVault` exists in `vaultLogic.ts` because a screen normalising
 * its own API payload rendered ₦0.00 over a real balance for weeks.
 *
 * ## What is NOT here
 *
 * The 1–28 rule, the frequency list and the weekday convention. Those come from
 * `GET /api/vault/auto-fund/limits`, because a client that hardcodes them will not know when the
 * server's rule changes — the same reason the fee preview is fetched rather than computed. This file
 * only formats what the server said.
 */

export type AutoFundFrequency = 'daily' | 'weekly' | 'monthly';
export type AutoFundStatus = 'active' | 'paused' | 'cancelled';

/** The schedule row, as `GET /api/vault/:id/auto-fund` returns it. */
export interface RawAutoFundSchedule {
  id: number;
  vaultId: number;
  amountKobo: number;
  frequency: string;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  startDate: string;
  endDate: string | null;
  status: string;
  nextRunAt: string;
  lastRunAt: string | null;
  cancelledReason: string | null;
}

/**
 * A schedule that has ENDED, as `stoppedSchedule` on the same response.
 *
 * A separate shape from `RawAutoFundSchedule` on purpose, and a smaller one. It carries no `id` and
 * no `status`: `cancelled` is terminal, so there is nothing to pause, resume or edit, and a type
 * that could reach those call sites would eventually be passed to one.
 */
export interface RawStoppedAutoFund {
  amountKobo: number;
  frequency: string;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  cancelledReason: string | null;
  stoppedAt: string | null;
}

/** One attempt at one date. Immutable on the server; read-only here. */
export interface RawAutoFundOccurrence {
  id: number;
  occurrenceKey: string;
  scheduledFor: string;
  amountKobo: number;
  status: string;
  skipReason: string | null;
  walletBalanceKobo: number | null;
}

export interface AutoFundSchedule {
  id: number;
  /** Naira. Converted once, here, so no screen divides by 100 for itself. */
  amount: number;
  frequency: AutoFundFrequency;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  status: AutoFundStatus;
  nextRunAt: Date | null;
  endDate: Date | null;
}

/**
 * Why a schedule ended.
 *
 * `unknown` is a real member, not a fallback for tidiness. Two of these reasons are written by the
 * platform and two by the customer, and the copy for each is a different sentence — so an
 * unrecognised value must not be silently rendered as one of the four we do recognise. It gets its
 * own honest sentence instead. Same argument as provider attribution on the admin side: guessing is
 * worse than admitting.
 */
export type AutoFundStopReason =
  | 'vault_cancelled'
  | 'vault_completed'
  | 'past_end_date'
  | 'customer'
  | 'unknown';

export interface StoppedAutoFund {
  /** Naira. What the schedule was moving while it ran. */
  amount: number;
  frequency: AutoFundFrequency;
  executionDay: number | null;
  executionHour: number;
  executionMinute: number;
  reason: AutoFundStopReason;
  stoppedAt: Date | null;
}

export interface AutoFundOccurrence {
  id: number;
  amount: number;
  scheduledFor: Date | null;
  status: 'funded' | 'insufficient_funds' | 'skipped';
  skipReason: string | null;
  /** Naira, or null when the outcome was not a shortfall. */
  walletBalance: number | null;
}

/**
 * Kobo integer to naira number.
 *
 * The server stores the configured amount in kobo deliberately, because it is multiplied by every
 * occurrence for the life of the schedule. Dividing at the boundary — once, here — is what keeps
 * that decision from leaking a `/ 100` into three components.
 */
function koboToNaira(kobo: number): number {
  return Math.round(kobo) / 100;
}

/** A safe `Date`, or null. An Invalid Date rendered as "Invalid Date" to the customer. */
function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toFrequency(value: string): AutoFundFrequency {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? value : 'monthly';
}

function toStatus(value: string): AutoFundStatus {
  return value === 'active' || value === 'paused' ? value : 'cancelled';
}

export function toAutoFundSchedule(raw: RawAutoFundSchedule | null): AutoFundSchedule | null {
  if (!raw) return null;
  return {
    id: raw.id,
    amount: koboToNaira(raw.amountKobo),
    frequency: toFrequency(raw.frequency),
    executionDay: raw.executionDay,
    executionHour: raw.executionHour,
    executionMinute: raw.executionMinute ?? 0,
    status: toStatus(raw.status),
    nextRunAt: toDate(raw.nextRunAt),
    endDate: toDate(raw.endDate),
  };
}

function toStopReason(value: string | null | undefined): AutoFundStopReason {
  switch (value) {
    case 'vault_cancelled':
    case 'vault_completed':
    case 'past_end_date':
    case 'customer':
      return value;
    default:
      return 'unknown';
  }
}

export function toStoppedAutoFund(raw: RawStoppedAutoFund | null | undefined): StoppedAutoFund | null {
  if (!raw) return null;
  return {
    amount: koboToNaira(raw.amountKobo),
    frequency: toFrequency(raw.frequency),
    executionDay: raw.executionDay,
    executionHour: raw.executionHour,
    executionMinute: raw.executionMinute ?? 0,
    reason: toStopReason(raw.cancelledReason),
    stoppedAt: toDate(raw.stoppedAt),
  };
}

/**
 * Why the schedule is no longer running, in the platform's own voice.
 *
 * ## Why the two halves are worded differently
 *
 * `vault_cancelled` and `vault_completed` are OUR decisions — the platform ended a standing
 * instruction as a side effect of something else. Those say "We stopped this", first person, because
 * naming the actor is the difference between an explanation and a shrug. `customer` and
 * `past_end_date` are the customer's own doing, so they are stated as fact without an actor
 * ("You stopped this" / "This reached the end date you set") — telling somebody *we* ended a thing
 * they ended themselves would read as us taking their decision away.
 *
 * Every branch also says what did NOT happen: no money is moving. That is the question behind the
 * complaint — a customer who cannot tell "stopped" from "still running" is budgeting around debits
 * that ended.
 */
export function stoppedReasonSentence(stopped: StoppedAutoFund): string {
  switch (stopped.reason) {
    case 'vault_cancelled':
      return 'We stopped this when the vault was closed. Nothing is moving into it now.';
    case 'vault_completed':
      return 'We stopped this once the vault reached its target. Nothing more is moving into it.';
    case 'past_end_date':
      return 'This reached the end date you set, so it finished. Nothing is moving into the vault now.';
    case 'customer':
      return 'You stopped this. Nothing is moving into the vault now.';
    default:
      /*
       * No invented cause. An unrecognised reason still gets the fact that matters — it ended, and
       * no money is moving — rather than being dressed up as one of the four sentences above.
       */
      return 'This is no longer running. Nothing is moving into the vault now.';
  }
}

/** What it used to do, past tense, so the stopped card is not read as a live instruction. */
export function stoppedCadenceSentence(
  stopped: StoppedAutoFund,
  formatMoney: (n: number) => string,
): string {
  return `Was moving ${formatMoney(stopped.amount)} ${cadenceSentence(
    stopped.frequency,
    stopped.executionDay,
    stopped.executionHour,
    stopped.executionMinute,
  ).toLowerCase()}`;
}

export function toAutoFundOccurrences(raw: unknown): AutoFundOccurrence[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r: RawAutoFundOccurrence) => ({
    id: r.id,
    amount: koboToNaira(r.amountKobo),
    scheduledFor: toDate(r.scheduledFor),
    status:
      r.status === 'funded' || r.status === 'insufficient_funds' ? r.status : 'skipped',
    skipReason: r.skipReason ?? null,
    walletBalance: typeof r.walletBalanceKobo === 'number' ? koboToNaira(r.walletBalanceKobo) : null,
  }));
}

/** Monday-first, matching the server's ISO convention where 1 = Monday. */
export const WEEKDAYS = [
  { value: 1, short: 'Mon', long: 'Monday' },
  { value: 2, short: 'Tue', long: 'Tuesday' },
  { value: 3, short: 'Wed', long: 'Wednesday' },
  { value: 4, short: 'Thu', long: 'Thursday' },
  { value: 5, short: 'Fri', long: 'Friday' },
  { value: 6, short: 'Sat', long: 'Saturday' },
  { value: 7, short: 'Sun', long: 'Sunday' },
] as const;

/** "1st", "2nd", "23rd" — for a day of the month in a sentence. */
export function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** 24h to a 12h clock label. The customer's own time — the server stores Africa/Lagos. */
export function timeLabel(hour: number, minute = 0): string {
  const h = ((hour % 24) + 24) % 24;
  const suffix = h < 12 ? 'am' : 'pm';
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return minute === 0
    ? `${twelve}${suffix}`
    : `${twelve}:${String(minute).padStart(2, '0')}${suffix}`;
}

/**
 * What the schedule does, in one sentence a customer can check.
 *
 * The whole point is that they can spot a mistake before authorising it. "Weekly" alone does not let
 * anybody notice they picked Tuesday instead of Thursday, which is why the day and the time are in
 * the sentence rather than in three separate labels.
 */
export function cadenceSentence(
  frequency: AutoFundFrequency,
  executionDay: number | null,
  executionHour: number,
  executionMinute = 0,
): string {
  const at = `at ${timeLabel(executionHour, executionMinute)}`;
  if (frequency === 'daily') return `Every day ${at}`;
  if (frequency === 'weekly') {
    const day = WEEKDAYS.find((d) => d.value === executionDay)?.long ?? 'Monday';
    return `Every ${day} ${at}`;
  }
  return `The ${ordinal(executionDay ?? 1)} of each month ${at}`;
}

/** The full sentence, amount included, for the confirmation and the summary card. */
export function scheduleSentence(schedule: AutoFundSchedule, formatMoney: (n: number) => string): string {
  return `${formatMoney(schedule.amount)} · ${cadenceSentence(
    schedule.frequency,
    schedule.executionDay,
    schedule.executionHour,
    schedule.executionMinute,
  ).toLowerCase()}`;
}

/**
 * Why an occurrence moved nothing, said plainly.
 *
 * Every branch names a cause. A generic "skipped" is the thing this exists to avoid: a customer who
 * cannot tell a deliberate stop from a broken schedule has to ask support, and the answer is already
 * in the row.
 */
export function occurrenceSentence(
  occurrence: AutoFundOccurrence,
  formatMoney: (n: number) => string,
): string {
  if (occurrence.status === 'funded') {
    return `${formatMoney(occurrence.amount)} moved into this vault.`;
  }
  if (occurrence.status === 'insufficient_funds') {
    /*
     * Names the balance as well as the amount. `preDebit.ts` learned the same lesson on the server
     * side: an amount due without the balance beside it makes the customer go and look it up.
     */
    const had = occurrence.walletBalance;
    return had === null
      ? `${formatMoney(occurrence.amount)} could not move — your wallet was short. Nothing was taken.`
      : `${formatMoney(occurrence.amount)} could not move — your wallet had ${formatMoney(had)}. Nothing was taken.`;
  }
  switch (occurrence.skipReason) {
    case 'vault_cancelled':
      return 'Skipped — this vault was closed.';
    case 'vault_completed':
      return 'Skipped — the vault had already reached its target.';
    case 'past_end_date':
      return 'Skipped — the schedule had reached its end date.';
    case 'schedule_inactive':
      return 'Skipped — the schedule was paused.';
    default:
      return 'Skipped. Nothing was taken.';
  }
}

/** Tone for the row, so a shortfall does not read as a success. */
export function occurrenceTone(occurrence: AutoFundOccurrence): 'positive' | 'warning' | 'muted' {
  if (occurrence.status === 'funded') return 'positive';
  if (occurrence.status === 'insufficient_funds') return 'warning';
  return 'muted';
}

export interface AutoFundDraft {
  amount: string;
  frequency: AutoFundFrequency;
  executionDay: number | null;
  executionHour: number;
  /**
   * `YYYY-MM-DD`, or null for "until I stop it".
   *
   * A string rather than a `Date` because that is what `DateField` speaks, and because a calendar
   * day is genuinely not an instant — storing it as a `Date` would attach a midnight in some
   * timezone and invite the question of which one. The server parses it as UTC midnight and compares
   * it against the scheduled instant.
   */
  endDate: string | null;
}

/** `YYYY-MM-DD` for a `Date`, in UTC, matching what `DateField` reads and writes. */
export function toDateInput(d: Date | null): string | null {
  if (!d || Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

export type DraftCheck = { ok: true; amount: number } | { ok: false; message: string };

/**
 * Is the draft safe to send?
 *
 * Mirrors `validateCadence` on the server, and does NOT replace it. The server's copy is the one that
 * protects the database; this one exists so the customer finds out before a round trip and before a
 * PIN prompt. Where the two could disagree, the limits are passed in from the server rather than
 * assumed — see `maxMonthlyDay`.
 */
export function checkDraft(draft: AutoFundDraft, maxMonthlyDay: number): DraftCheck {
  const amount = Number.parseFloat(draft.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, message: 'Enter an amount greater than zero.' };
  }
  /*
   * Two decimals maximum. The server takes kobo and rejects a third decimal outright; catching it
   * here means the customer is told "kobo, not fractions of one" rather than getting a 400.
   */
  if (Math.round(amount * 100) !== Number((amount * 100).toFixed(4))) {
    return { ok: false, message: 'Amounts go down to kobo — two decimal places at most.' };
  }
  if (draft.frequency === 'weekly' && !draft.executionDay) {
    return { ok: false, message: 'Choose which day of the week.' };
  }
  if (draft.frequency === 'monthly') {
    if (!draft.executionDay) return { ok: false, message: 'Choose which day of the month.' };
    if (draft.executionDay > maxMonthlyDay) {
      return {
        ok: false,
        // The reason, not just the bound — see the server's copy for why.
        message: `Pick a day from 1 to ${maxMonthlyDay}, so the date exists in every month.`,
      };
    }
  }
  if (draft.endDate) {
    const end = new Date(`${draft.endDate}T23:59:59.000Z`);
    if (Number.isNaN(end.getTime())) {
      return { ok: false, message: 'That end date is not a real date.' };
    }
    /*
     * Compared at the END of the chosen day, not its midnight. Picking "today" means "fund me up to
     * and including today", and treating it as 00:00 would reject a date the customer reasonably
     * considers still in progress.
     */
    if (end.getTime() <= Date.now()) {
      return { ok: false, message: 'An end date has to be in the future.' };
    }
  }
  return { ok: true, amount };
}

/** The request body for create and edit. One shape, so the two cannot drift. */
export function draftToBody(draft: AutoFundDraft, amount: number) {
  return {
    amount,
    frequency: draft.frequency,
    /* Null for daily — the server REJECTS a day sent with a daily frequency rather than ignoring it. */
    executionDay: draft.frequency === 'daily' ? null : draft.executionDay,
    executionHour: draft.executionHour,
    executionMinute: 0,
    /*
     * End of the chosen day, for the same reason `checkDraft` compares against it: the customer means
     * "including this date". Sending midnight would silently drop the last occurrence.
     */
    endDate: draft.endDate ? `${draft.endDate}T23:59:59.000Z` : null,
  };
}

/** The draft a form starts from when editing, so nothing is silently reset. */
export function draftFromSchedule(schedule: AutoFundSchedule): AutoFundDraft {
  return {
    amount: schedule.amount.toFixed(2),
    frequency: schedule.frequency,
    executionDay: schedule.executionDay,
    executionHour: schedule.executionHour,
    endDate: toDateInput(schedule.endDate),
  };
}

/** A sensible starting point for a new schedule: monthly on the 1st, 9am. */
export function emptyDraft(): AutoFundDraft {
  return { amount: '', frequency: 'monthly', executionDay: 1, executionHour: 9, endDate: null };
}
