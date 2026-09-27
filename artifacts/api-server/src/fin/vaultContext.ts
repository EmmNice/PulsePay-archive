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
// No interest projection. `vault_savings.interest_rate` exists, but the accrual rules live in
// the settlement path and are not reproduced here — a maturity figure computed a second way
// would eventually contradict the one the customer is paid. Fin reports the rate on record and
// the principal, and says it cannot project the final figure.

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
}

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
  saved: number;
  target: number;
  remaining: number;
  /** 0–100, rounded. Capped at 100 so an overfunded vault does not read as 143% complete. */
  progressPercent: number;
  interestRatePercent: number | null;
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
  /** Set when the customer has no vault at all, so the prompt can say so positively. */
  none: boolean;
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
  let totalSaved = 0;

  for (const v of params.vaults) {
    const vaultId = Number(v.id);
    const saved = round2(Math.abs(Number(v.savedAmount) || 0));
    const target = round2(Math.abs(Number(v.targetAmount) || 0));
    totalSaved += saved;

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

    vaults.push({
      name: String(v.name ?? "").trim() || "Vault",
      state: vaultState(v),
      saved,
      target,
      remaining: round2(Math.max(0, target - saved)),
      progressPercent: target > 0 ? Math.min(100, Math.round((saved / target) * 100)) : 0,
      interestRatePercent: (() => {
        const rate = Number(v.interestRate);
        return Number.isFinite(rate) ? round2(rate) : null;
      })(),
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

  return {
    vaults,
    totalSaved: round2(totalSaved),
    none: vaults.length === 0,
    ...(params.configVersions
      ? { autoFundHistory: buildAutoFundHistory(params.configVersions) }
      : {}),
  };
}
