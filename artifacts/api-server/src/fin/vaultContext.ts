// Pulse Vault and Auto Fund, as configuration rather than as a single number.
//
// Before this module, the whole of a customer's savings reached Fin as one scalar — the sum of
// `saved_amount` across their live vaults — assembled inline in the money-chat route and used
// only to score one dimension of the health indicator. Every other fact about a vault was
// invisible: its name, its target, how far along it was, whether it was locked, and above all
// whether anything was scheduled to fund it.
//
// So "how often did I set my Auto Fund?" got "your records don't show the frequency, open the
// Vault" — while `vault_auto_fund_schedules` sat in the same database holding frequency,
// amount, execution day, execution time, start date, end date, next run and last run.
//
// ## Current configuration is not historical activity
//
// This is the distinction the module is built around. A schedule row IS the answer to "what is
// my Auto Fund"; the occurrence rows are the answer to "what has it actually done". They can
// disagree — a customer who moved from ₦5,000 every Friday to ₦10,000 every Monday has three
// old Friday occurrences and one current Monday schedule — and inferring the cadence from the
// occurrences would confidently report the arrangement the customer just replaced.
//
// `schedule` therefore comes only from the schedule row, `contributions` only from occurrence
// rows, and they are rendered under separate headings that say which is which.
//
// ## Why the cadence is described and not computed
//
// `describeCadence` turns (frequency, executionDay, executionHour, executionMinute) into
// "every Monday at 09:00" using the same ISO day numbering the DB check constraint enforces
// (1 = Monday … 7 = Sunday, and 1–28 for monthly). Handing the model four numeric columns and
// asking it to phrase them is how "every Monday" becomes "every month on the 1st".
//
// ## What is deliberately NOT here
//
// No interest rate, and no projection built from one. `vault_savings.interest_rate` exists and is
// written as 0, but nothing in the product ever accrues or credits it — there is no accrual job, no
// settlement path and no ledger entry for it anywhere. A Vault pays nothing; the Vault screen says so
// in as many words ("no interest, no returns — the lock is the point").
//
// It used to be sent, and Fin quoted it: customers were told their Vault carried 7% a year and would
// never have received a naira of it. A rate the product cannot pay must not reach the model at all,
// because an instruction not to mention it is a weaker guarantee than not having it.

import {
  AUTOFUND_ACTIVE,
  AUTOFUND_PAUSED,
  AUTOFUND_CANCELLED,
  OCCURRENCE_FUNDED,
  OCCURRENCE_INSUFFICIENT,
  OCCURRENCE_SKIPPED,
} from "../vault/autoFundPolicy.js";

/** Most contribution attempts carried for one vault, newest first. */
export const MAX_CONTRIBUTIONS = 12;

const DAY_MS = 86_400_000;

/** ISO day-of-week names, indexed to match the DB constraint: 1 = Monday. */
const ISO_DAY_NAMES: readonly string[] = [
  "",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function koboToNaira(kobo: unknown): number {
  const n = Number(kobo);
  return Number.isFinite(n) ? round2(n / 100) : 0;
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function ordinal(n: number): string {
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

/**
 * Phrase a cadence the way the customer set it up.
 *
 * Returns "" when the columns do not establish one — an unrecognised frequency, or a weekly
 * schedule with no day. An empty string makes the caller say the cadence is not established
 * rather than guessing at it.
 */
export function describeCadence(params: {
  frequency?: string | null;
  executionDay?: number | null;
  executionHour?: number | null;
  executionMinute?: number | null;
}): string {
  const frequency = String(params.frequency ?? "").trim().toLowerCase();
  const hour = Number(params.executionHour);
  const minute = Number(params.executionMinute ?? 0);

  const at =
    Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(minute) && minute >= 0 && minute <= 59
      ? ` at ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
      : "";

  if (frequency === "daily") return `every day${at}`;

  if (frequency === "weekly") {
    const day = Number(params.executionDay);
    if (!Number.isInteger(day) || day < 1 || day > 7) return "";
    return `every ${ISO_DAY_NAMES[day]}${at}`;
  }

  if (frequency === "monthly") {
    const day = Number(params.executionDay);
    if (!Number.isInteger(day) || day < 1 || day > 28) return "";
    return `on the ${ordinal(day)} of every month${at}`;
  }

  return "";
}

export interface AutoFundScheduleRecord {
  id?: number | null;
  vaultId?: number | null;
  amountKobo: unknown;
  frequency?: string | null;
  executionDay?: number | null;
  executionHour?: number | null;
  executionMinute?: number | null;
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  status?: string | null;
  nextRunAt?: Date | string | null;
  lastRunAt?: Date | string | null;
  cancelledReason?: string | null;
}

export interface AutoFundOccurrenceRecord {
  vaultId?: number | null;
  scheduledFor?: Date | string | null;
  amountKobo: unknown;
  status?: string | null;
  skipReason?: string | null;
}

export interface VaultRecord {
  id?: number | null;
  name?: string | null;
  targetAmount: unknown;
  savedAmount: unknown;
  interestRate?: unknown;
  lockUntil?: Date | string | null;
  isLocked?: boolean | null;
  isBroken?: boolean | null;
  isCompleted?: boolean | null;
  createdAt?: Date | string | null;
  /**
   * When this vault was withdrawn, from its payout row. Null when it is still open.
   *
   * `vault_savings` has no `broken_at` column, so this is attached by the caller from
   * `getVaultClosures`. Its absence on a withdrawn vault is meaningful — see `isStaleClosure`.
   */
  closedAt?: Date | string | null;
}

/**
 * How long a withdrawn Vault stays worth mentioning.
 *
 * A customer emptied a vault and, weeks later, Fin was still listing it beside the ones they actually
 * had — reporting a ₦0 balance on a plan they had finished with and treating it as part of their
 * savings picture. It is not: the money is gone, the plan is over, and bringing it up unprompted makes
 * every answer about savings noisier than it needs to be.
 *
 * Seven days is the window where it is still live news — "did my withdrawal land?" is a real question
 * the day after, and a plausible one a week after. After that it is history, and history is only
 * interesting when somebody asks for it.
 */
export const VAULT_STALE_AFTER_DAYS = 7;

const MS_PER_DAY = 86_400_000;

/** Payout statuses that do NOT close a vault: the money went back and `is_broken` was cleared. */
const PAYOUT_REVERSED_STATUSES = new Set(["cancelled", "failed"]);

export interface AutoFundContext {
  /** active | paused | cancelled, verbatim from the schedule row. */
  status: string;
  amount: number;
  frequency: string;
  /** "every Monday at 09:00", or "" when the columns do not establish a cadence. */
  cadence: string;
  nextRunOn: string | null;
  daysUntilNextRun: number | null;
  lastRunOn: string | null;
  startedOn: string | null;
  endsOn: string | null;
  cancelledReason: string | null;
  /** True only for an active schedule with a future run date — i.e. money really is coming. */
  willRun: boolean;
}

export interface VaultContribution {
  date: string;
  amount: number;
  /** funded | insufficient_funds | skipped, verbatim. */
  status: string;
  skipReason: string | null;
}

export interface VaultContext {
  name: string;
  state: "saving" | "completed" | "broken";
  /** The day it was withdrawn, for a closed vault. Null for one still open. */
  closedOn: string | null;
  /** Whole days since it was withdrawn, so the prompt can say "three weeks ago" without arithmetic. */
  daysSinceClosed: number | null;
  saved: number;
  target: number;
  remaining: number;
  /** 0–100, rounded. Capped at 100 so an overfunded vault does not read as 143% complete. */
  progressPercent: number;

  locked: boolean;
  lockedUntil: string | null;
  startedOn: string | null;
  /** The CURRENT arrangement. Null means nothing is scheduled — not that nothing ever was. */
  autoFund: AutoFundContext | null;
  /** What the schedule has actually done. History, never read as configuration. */
  contributions: VaultContribution[];
  fundedContributionCount: number;
  missedContributionCount: number;
}

/**
 * A configuration this schedule used to have, from the authoritative version history.
 *
 * This is what makes "what was my Auto Fund before?" answerable without inference. Before the
 * history table existed the only available evidence was past occurrences, and reading a cadence out
 * of those cannot distinguish a setting that was changed from one that simply did not fire.
 */
export interface AutoFundHistoryEntry {
  amount: number;
  frequency: string;
  /** "every Friday at 09:00", or "" when the stored columns do not establish one. */
  cadence: string;
  status: string;
  /** When this configuration took effect, and when it stopped being the truth. */
  effectiveFrom: string;
  effectiveTo: string | null;
  /** created | amount_changed | cadence_changed | paused | resumed | cancelled | … */
  changeReason: string;
  /** True when this version was reconstructed by the migration rather than observed. */
  backfilled: boolean;
  /** True when this version was set up inside Fin. */
  viaFin: boolean;
}

export interface VaultsContext {
  vaults: VaultContext[];
  totalSaved: number;
  /**
   * Set when the customer has no vault OPEN, so the prompt can say so positively.
   *
   * "Open" rather than "at all": a vault withdrawn months ago is filtered out of `vaults`, and it would
   * be wrong for the prompt to turn that into "you have never had a Vault". The prompt wording is
   * scoped to match.
   */
  none: boolean;
  /**
   * Vaults withdrawn more than `VAULT_STALE_AFTER_DAYS` ago.
   *
   * Present ONLY on a turn where the customer's own message asked about a closed vault. Absent the rest
   * of the time, and absent rather than empty — an empty array in the context is something a prompt can
   * count and mention, and the point of this is that Fin says nothing about them unless asked.
   */
  archived?: VaultContext[];
  /**
   * Superseded configurations, newest first. Present but empty means the history table was read and
   * holds nothing earlier — which is a different statement from "not available", and the prompt
   * distinguishes them.
   */
  autoFundHistory?: AutoFundHistoryEntry[];
}

function vaultState(v: VaultRecord): VaultContext["state"] {
  if (v.isBroken) return "broken";
  if (v.isCompleted) return "completed";
  return "saving";
}

/** One payout row, narrowed to what dating a closure needs. */
export interface VaultPayoutRecord {
  vaultId: number | null;
  status?: string | null;
  requestedAt?: Date | string | null;
  creditedAt?: Date | string | null;
}

/**
 * The date each vault was withdrawn, from its payout rows.
 *
 * `credited_at` is preferred over `requested_at` because it is when the money actually reached the
 * wallet — the moment a customer would call the withdrawal done. `requested_at` is the fallback for a
 * payout still inside its cancellable hold, which is genuinely recent either way.
 *
 * Cancelled and failed payouts are skipped. A cancellation restores the principal and clears
 * `is_broken`, so treating one as a closure would date something that was undone — and would age out a
 * vault the customer still has.
 *
 * The NEWEST qualifying payout wins, because a vault can be broken, restored by a cancellation, and
 * broken again; only the last one describes its current state.
 */
export function resolveVaultClosures(
  payouts: readonly VaultPayoutRecord[],
): Map<number, Date> {
  const closures = new Map<number, Date>();

  for (const p of payouts) {
    // `> 0` and not merely `isInteger`: `Number(null)` is 0, which is an integer, so a row with no
    // vault id would otherwise be filed under vault 0 and could age out a real vault sharing that key.
    const vaultId = Number(p.vaultId);
    if (!Number.isInteger(vaultId) || vaultId <= 0) continue;

    const status = String(p.status ?? "").trim().toLowerCase();
    if (PAYOUT_REVERSED_STATUSES.has(status)) continue;

    const at = toDate(p.creditedAt) ?? toDate(p.requestedAt);
    if (!at) continue;

    const existing = closures.get(vaultId);
    if (!existing || at.getTime() > existing.getTime()) closures.set(vaultId, at);
  }

  return closures;
}

/**
 * Is this vault old news?
 *
 * Only a WITHDRAWN vault can be. A completed one — target reached — still holds the customer's money
 * and is very much current; `storage.claimVault` sets `is_completed: false` when it pays out, so the
 * two states never overlap and "completed" is never aged out.
 *
 * An undated withdrawal counts as stale. Every vault broken through `claimVault` gets a payout row in
 * the same transaction, so a missing date means the closure predates that record keeping — which makes
 * it old by definition. The alternative, treating unknown as recent, would keep exactly the vaults
 * this exists to stop volunteering.
 */
function isStaleClosure(v: VaultRecord, now: Date): boolean {
  if (!v.isBroken) return false;

  const closedAt = toDate(v.closedAt);
  if (!closedAt) return true;

  return now.getTime() - closedAt.getTime() > VAULT_STALE_AFTER_DAYS * MS_PER_DAY;
}

/** Words for having taken the money out. */
const CLOSED_VAULT_INTENT =
  /\b(withdrew|withdrawn|withdraw|withdrawal|withdrawals|broke|broken|break|breaking|closed?|closing|released?|claimed?|claiming|cash(?:ed)?\s*-?\s*out|took\s+out|take\s+out|taken\s+out|liquidat\w+|emptied|empty|terminated|ended|finished|stopped)\b/i;

/** Words for asking about the past rather than the present. */
const VAULT_HISTORY_INTENT =
  /\b(all|every|past|previous|prior|old|older|former|history|before|earlier|used\s+to|ever|since|last\s+(?:month|year)|archive[ds]?)\b/i;

/** Words that make the question about a Vault at all. */
const VAULT_SUBJECT = /\b(vault|vaults|saving|savings|plan|plans|pot|pots)\b/i;

/** A name short enough to appear inside ordinary words is not safe to match on. */
const MIN_MATCHABLE_NAME = 3;

/**
 * Did the customer ask about a closed Vault?
 *
 * This is the "unless they ask" half of the rule, and it is what makes the ageing safe to be strict
 * about. Closed vaults are absent from every other turn; the moment a message is about one, the very
 * same turn gets the data — so there is no round trip where Fin has to say "let me look that up",
 * which it cannot do.
 *
 * Three ways in, any of which is enough:
 *   - they named the vault. Most specific, and the one that matters most: "what happened to my House
 *     vault" should work whether or not they used the word "withdrew".
 *   - they used the words for taking money out, about a vault.
 *   - they asked about vaults in the past tense, or for all of them.
 */
export function closedVaultQuestion(params: {
  message: string;
  closedVaultNames: readonly string[];
}): boolean {
  const message = String(params.message ?? "");
  if (!message.trim()) return false;

  for (const raw of params.closedVaultNames) {
    const name = String(raw ?? "").trim();
    if (name.length < MIN_MATCHABLE_NAME) continue;
    if (message.toLowerCase().includes(name.toLowerCase())) return true;
  }

  if (!VAULT_SUBJECT.test(message)) return false;
  return CLOSED_VAULT_INTENT.test(message) || VAULT_HISTORY_INTENT.test(message);
}

function buildAutoFund(
  schedule: AutoFundScheduleRecord | undefined,
  now: Date,
): AutoFundContext | null {
  if (!schedule) return null;

  const status = String(schedule.status ?? "").trim().toLowerCase() || AUTOFUND_ACTIVE;
  const next = toDate(schedule.nextRunAt);
  const amount = koboToNaira(schedule.amountKobo);
  const frequency = String(schedule.frequency ?? "").trim().toLowerCase();

  // A cancelled schedule has a stale nextRunAt — the worker stops reading it but nothing
  // clears it. Presenting that date as an upcoming contribution would promise a debit that
  // will never happen, so willRun requires the status as well as the date.
  const willRun = status === AUTOFUND_ACTIVE && next !== null && next.getTime() > now.getTime();

  return {
    status,
    amount,
    frequency,
    cadence: describeCadence(schedule),
    nextRunOn: next ? isoDay(next) : null,
    daysUntilNextRun: next ? Math.round((next.getTime() - now.getTime()) / DAY_MS) : null,
    lastRunOn: (() => {
      const last = toDate(schedule.lastRunAt);
      return last ? isoDay(last) : null;
    })(),
    startedOn: (() => {
      const start = toDate(schedule.startDate);
      return start ? isoDay(start) : null;
    })(),
    endsOn: (() => {
      const end = toDate(schedule.endDate);
      return end ? isoDay(end) : null;
    })(),
    cancelledReason:
      status === AUTOFUND_CANCELLED ? String(schedule.cancelledReason ?? "").trim() || null : null,
    willRun,
  };
}

/**
 * Assemble the customer's vaults, each with its current Auto Fund arrangement and its
 * contribution history.
 *
 * A vault keeps at most one live schedule (enforced by a partial unique index on
 * active-or-paused rows), so where several rows exist for one vault the live one is preferred
 * and a cancelled row is used only when it is all there is — that is still the honest answer
 * to "is anything scheduled?", and it carries the reason it stopped.
 */
export interface AutoFundConfigVersionRecord {
  amountKobo: unknown;
  frequency?: string | null;
  executionDay?: number | null;
  executionHour?: number | null;
  executionMinute?: number | null;
  status?: string | null;
  effectiveFrom?: Date | string | null;
  effectiveTo?: Date | string | null;
  changeReason?: string | null;
  changedBy?: string | null;
}

/**
 * Turn version rows into superseded configurations.
 *
 * Only CLOSED versions are returned (`effectiveTo` set). The open one is the current configuration
 * and is already described by `autoFund` — including it here would give the model two descriptions
 * of the same arrangement, one of them labelled "before".
 */
export function buildAutoFundHistory(
  rows: readonly AutoFundConfigVersionRecord[],
  maxEntries = 6,
): AutoFundHistoryEntry[] {
  return rows
    .filter((r) => toDate(r.effectiveTo) !== null)
    .map((r) => {
      const from = toDate(r.effectiveFrom);
      const to = toDate(r.effectiveTo);
      const changedBy = String(r.changedBy ?? "");
      return {
        amount: koboToNaira(r.amountKobo),
        frequency: String(r.frequency ?? "").trim().toLowerCase(),
        cadence: describeCadence(r),
        status: String(r.status ?? "").trim().toLowerCase() || "unknown",
        effectiveFrom: from ? isoDay(from) : "unknown date",
        effectiveTo: to ? isoDay(to) : null,
        changeReason: String(r.changeReason ?? "").trim() || "unknown",
        // A backfilled version states the settings correctly but was not observed being created, so
        // it must not be presented as "what you originally chose".
        backfilled: changedBy === "system:backfill",
        viaFin: changedBy === "customer:fin",
      };
    })
    .sort((a, b) => (a.effectiveTo ?? "") < (b.effectiveTo ?? "") ? 1 : -1)
    .slice(0, maxEntries);
}

export function buildVaultsContext(params: {
  vaults: readonly VaultRecord[];
  schedules?: readonly AutoFundScheduleRecord[];
  occurrences?: readonly AutoFundOccurrenceRecord[];
  configVersions?: readonly AutoFundConfigVersionRecord[];
  now?: Date;
  maxContributions?: number;
  /**
   * Include Vaults withdrawn more than `VAULT_STALE_AFTER_DAYS` ago.
   *
   * False by default, and that default is the feature: a closed vault is not part of the savings
   * picture and mentioning it unprompted only adds noise. Set to true for a turn where the customer
   * asked — `closedVaultQuestion` decides that from their own words.
   */
  includeClosed?: boolean;
}): VaultsContext {
  const now = params.now ?? new Date();
  const maxContributions = params.maxContributions ?? MAX_CONTRIBUTIONS;

  const scheduleByVault = new Map<number, AutoFundScheduleRecord>();
  for (const s of params.schedules ?? []) {
    const vaultId = Number(s.vaultId);
    if (!Number.isFinite(vaultId)) continue;
    const status = String(s.status ?? "").trim().toLowerCase();
    const existing = scheduleByVault.get(vaultId);
    if (!existing) {
      scheduleByVault.set(vaultId, s);
      continue;
    }
    const existingStatus = String(existing.status ?? "").trim().toLowerCase();
    const existingIsLive = existingStatus === AUTOFUND_ACTIVE || existingStatus === AUTOFUND_PAUSED;
    const candidateIsLive = status === AUTOFUND_ACTIVE || status === AUTOFUND_PAUSED;
    if (candidateIsLive && !existingIsLive) scheduleByVault.set(vaultId, s);
  }

  const occurrencesByVault = new Map<number, AutoFundOccurrenceRecord[]>();
  for (const o of params.occurrences ?? []) {
    const vaultId = Number(o.vaultId);
    if (!Number.isFinite(vaultId)) continue;
    const list = occurrencesByVault.get(vaultId) ?? [];
    list.push(o);
    occurrencesByVault.set(vaultId, list);
  }

  const vaults: VaultContext[] = [];
  const archived: VaultContext[] = [];
  let totalSaved = 0;

  for (const v of params.vaults) {
    const stale = isStaleClosure(v, now);
    const vaultId = Number(v.id);
    const saved = round2(Math.abs(Number(v.savedAmount) || 0));
    const target = round2(Math.abs(Number(v.targetAmount) || 0));
    // A withdrawn vault holds nothing — `claimVault` zeroes it — so this is arithmetic that happens to
    // be unaffected. Scoped to the live list anyway, so "total across all Vaults" cannot drift if a
    // closed row ever kept a balance.
    if (!stale) totalSaved += saved;

    const raw = occurrencesByVault.get(vaultId) ?? [];
    const sorted = [...raw].sort((a, b) => {
      const at = toDate(a.scheduledFor)?.getTime() ?? 0;
      const bt = toDate(b.scheduledFor)?.getTime() ?? 0;
      return bt - at;
    });

    const contributions: VaultContribution[] = sorted.slice(0, maxContributions).map((o) => {
      const at = toDate(o.scheduledFor);
      const status = String(o.status ?? "").trim().toLowerCase() || "unknown";
      return {
        date: at ? isoDay(at) : "unknown date",
        amount: koboToNaira(o.amountKobo),
        status,
        skipReason: status === OCCURRENCE_SKIPPED ? String(o.skipReason ?? "").trim() || null : null,
      };
    });

    const closedAt = toDate(v.closedAt);

    (stale ? archived : vaults).push({
      name: String(v.name ?? "").trim() || "Vault",
      state: vaultState(v),
      closedOn: v.isBroken && closedAt ? isoDay(closedAt) : null,
      daysSinceClosed:
        v.isBroken && closedAt
          ? Math.max(0, Math.floor((now.getTime() - closedAt.getTime()) / MS_PER_DAY))
          : null,
      saved,
      target,
      remaining: round2(Math.max(0, target - saved)),
      progressPercent: target > 0 ? Math.min(100, Math.round((saved / target) * 100)) : 0,
      locked: Boolean(v.isLocked),
      lockedUntil: (() => {
        const until = toDate(v.lockUntil);
        return until ? isoDay(until) : null;
      })(),
      startedOn: (() => {
        const created = toDate(v.createdAt);
        return created ? isoDay(created) : null;
      })(),
      autoFund: buildAutoFund(scheduleByVault.get(vaultId), now),
      contributions,
      fundedContributionCount: sorted.filter(
        (o) => String(o.status ?? "").trim().toLowerCase() === OCCURRENCE_FUNDED,
      ).length,
      missedContributionCount: sorted.filter(
        (o) => String(o.status ?? "").trim().toLowerCase() === OCCURRENCE_INSUFFICIENT,
      ).length,
    });
  }

  // Largest first: the vault holding the most money is the one a bare "my vault" means.
  vaults.sort((a, b) => b.saved - a.saved);
  // Most recently closed first: the one they are most likely asking about.
  archived.sort((a, b) => (a.daysSinceClosed ?? Infinity) - (b.daysSinceClosed ?? Infinity));

  return {
    vaults,
    totalSaved: round2(totalSaved),
    none: vaults.length === 0,
    // Omitted entirely when they did not ask, and omitted when there are none — an empty array is
    // something a prompt can count and mention.
    ...(params.includeClosed && archived.length ? { archived } : {}),
    ...(params.configVersions
      ? { autoFundHistory: buildAutoFundHistory(params.configVersions) }
      : {}),
  };
}

/** The names of Vaults that would be aged out, so a caller can match a question against them. */
export function staleClosedVaultNames(
  vaults: readonly VaultRecord[],
  now: Date = new Date(),
): string[] {
  return vaults
    .filter((v) => isStaleClosure(v, now))
    .map((v) => String(v.name ?? "").trim())
    .filter(Boolean);
}
