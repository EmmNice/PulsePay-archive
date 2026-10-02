import { formatReadableDate, formatVaultDisplayName } from './displayFormatters';
import type { Vault } from './types';

export interface RawVault {
  id: number;
  name: string;
  savedAmount?: string | number | null;
  targetAmount?: string | number | null;
  isLocked?: boolean | null;
  isBroken?: boolean | null;
  isCompleted?: boolean | null;
  lockUntil?: string | null;
  createdAt?: string | null;
  currency?: string | null;
  balance?: string | number | null;
  target?: string | number | null;
}

function num(...candidates: Array<string | number | null | undefined>): number {
  for (const value of candidates) {
    if (value === null || value === undefined || value === '') continue;
    const parsed = typeof value === 'number' ? value : parseFloat(String(value));
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function vaultStatus(raw: Pick<RawVault, 'isBroken' | 'isCompleted' | 'isLocked'>): string {
  if (raw.isBroken) return 'broken';
  if (raw.isCompleted) return 'completed';
  if (raw.isLocked) return 'locked';
  return 'active';
}

export function toVault(raw: RawVault): Vault {
  return {
    id: raw.id,
    name: formatVaultDisplayName(raw.name),
    balance: num(raw.balance, raw.savedAmount),
    target: num(raw.target, raw.targetAmount),
    currency: raw.currency ?? 'NGN',
    status: vaultStatus(raw),
    createdAt: raw.createdAt ?? undefined,
    isLocked: !!raw.isLocked,
    lockUntil: raw.lockUntil ?? null,
  };
}

/**
 * The vault's lock terms in one sentence — the same rule the server prices with (api-server
 * vault/policy.ts quoteVaultBreak): a penalty only while a vault is locked AND before its date.
 * Display only: the figure charged is always the server's withdraw-preview quote.
 */
export function lockTermsLine(
  vault: { isLocked?: boolean; lockUntil?: string | null },
  now: Date = new Date(),
): { tone: 'locked' | 'open'; text: string } {
  const until = vault.lockUntil ? new Date(vault.lockUntil) : null;
  if (vault.isLocked && until && !Number.isNaN(until.getTime()) && now < until) {
    return {
      tone: 'locked',
      text: `Locked until ${formatReadableDate(until.toISOString())}. Withdrawing before then costs a ${EARLY_BREAK_RATE_COPY} early-break penalty.`,
    };
  }
  if (vault.isLocked && until) {
    return { tone: 'open', text: 'The lock has ended. Withdraw any time, with no penalty.' };
  }
  return { tone: 'open', text: 'Flexible vault — no lock date. Withdraw any time, with no penalty.' };
}

/**
 * Automatic funding can be STARTED on locked vaults only — the server refuses it on a Flexible one
 * (409 `AUTOFUND_FLEXIBLE_VAULT`). A schedule that already exists on a Flexible vault, from before
 * that rule, is still shown and can still be paused, edited or cancelled.
 */
export function canStartAutoFund(vault: { isLocked?: boolean } | null | undefined): boolean {
  return vault?.isLocked === true;
}

export const FLEXIBLE_AUTOFUND_COPY =
  'Automatic funding is only available on locked vaults. You can deposit into this flexible vault any time.';

export function toVaults(raw: unknown): Vault[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r) => r && typeof r === 'object').map((r) => toVault(r as RawVault));
}

export const LOCK_OPTIONS: ReadonlyArray<{ days: number; short: string; label: string }> = [
  { days: 0, short: 'Flexible', label: 'Flexible (no lock)' },
  { days: 7, short: '7 days', label: '7 days (1 week)' },
  { days: 14, short: '14 days', label: '14 days (2 weeks)' },
  { days: 21, short: '21 days', label: '21 days (3 weeks)' },
  { days: 30, short: '30 days', label: '30 days (1 month)' },
  { days: 90, short: '90 days', label: '90 days (3 months)' },
  { days: 180, short: '180 days', label: '180 days (6 months)' },
];

export const VAULT_MAX_LOCK_DAYS = 365;

export function lockDaysUntil(date: Date, now: Date = new Date()): number {
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = startOf(date) - startOf(now);
  if (diff <= 0) return 0;
  return Math.round(diff / 86400000);
}

export function maxLockDate(now: Date = new Date()): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() + VAULT_MAX_LOCK_DAYS);
  return d;
}

export function minLockDate(now: Date = new Date()): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() + 1);
  return d;
}

export function lockUnlockDate(days: number, now: Date = new Date()): Date | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() + Math.round(days));
  return d;
}

export const EARLY_BREAK_RATE_COPY = '2.5%';

export interface RawVaultPayout {
  id: number;
  vaultId: number;
  vaultName?: string | null;
  gross?: number | string | null;
  penalty?: number | string | null;
  net?: number | string | null;
  status?: string | null;
  requestedAt?: string | null;
  availableAt?: string | null;
  holdMinutes?: number | null;
  minutesRemaining?: number | null;
  cancellable?: boolean | null;
}

export interface VaultPayout {
  id: number;
  vaultId: number;
  vaultName: string;
  gross: number;
  penalty: number;
  net: number;
  status: 'pending' | 'credited' | 'cancelled' | 'failed';
  availableAt?: string;
  holdMinutes: number;
  minutesRemaining: number;
  cancellable: boolean;
}

const PAYOUT_STATUSES = ['pending', 'credited', 'cancelled', 'failed'] as const;

export function toVaultPayout(raw: RawVaultPayout): VaultPayout {
  const status = PAYOUT_STATUSES.includes(raw.status as any)
    ? (raw.status as VaultPayout['status'])
    : 'failed';
  return {
    id: raw.id,
    vaultId: raw.vaultId,
    vaultName: formatVaultDisplayName(raw.vaultName ?? '') || 'your vault',
    gross: num(raw.gross),
    penalty: num(raw.penalty),
    net: num(raw.net),
    status,
    availableAt: raw.availableAt ?? undefined,
    holdMinutes: num(raw.holdMinutes) || 30,
    minutesRemaining: num(raw.minutesRemaining),
    cancellable: Boolean(raw.cancellable) && status === 'pending',
  };
}

export function toVaultPayouts(raw: unknown): VaultPayout[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r) => r && typeof r === 'object').map((r) => toVaultPayout(r as RawVaultPayout));
}

export function pendingPayouts(payouts: VaultPayout[]): VaultPayout[] {
  return payouts.filter((p) => p.status === 'pending');
}

export function pendingPayoutFor(payouts: VaultPayout[], vaultId: number): VaultPayout | undefined {
  return pendingPayouts(payouts).find((p) => p.vaultId === vaultId);
}

export function withPendingPayouts(vaults: Vault[], payouts: VaultPayout[]): Vault[] {
  const pending = pendingPayouts(payouts);
  if (pending.length === 0) return vaults;
  const byVault = new Set(pending.map((p) => p.vaultId));
  return vaults.map((v) => (byVault.has(v.id) ? { ...v, status: 'withdrawing' } : v));
}

export function payoutEtaLabel(payout: Pick<VaultPayout, 'minutesRemaining'>): string {
  const mins = payout.minutesRemaining;
  if (mins <= 0) return 'Arriving now';
  if (mins === 1) return 'Arriving in about 1 minute';
  return `Arriving in about ${mins} minutes`;
}

export function vaultProgress(vault: Pick<Vault, 'balance' | 'target'>): number {
  if (!vault.target || vault.target <= 0) return 0;
  return Math.max(0, Math.min(100, (vault.balance / vault.target) * 100));
}

export const WEEKDAY_INITIALS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

export function monthGrid(year: number, month: number): (Date | null)[][] {
  const first = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells: (Date | null)[] = Array.from({ length: first.getDay() }, () => null);
  for (let day = 1; day <= daysInMonth; day += 1) cells.push(new Date(year, month, day));
  while (cells.length % 7 !== 0) cells.push(null);

  const weeks: (Date | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

export function isSameDay(a: Date | null, b: Date | null): boolean {
  if (!a || !b) return false;
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function isSelectableLockDate(date: Date | null, min: Date, max: Date): boolean {
  if (!date) return false;
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const lo = new Date(min.getFullYear(), min.getMonth(), min.getDate()).getTime();
  const hi = new Date(max.getFullYear(), max.getMonth(), max.getDate()).getTime();
  return day >= lo && day <= hi;
}

export function monthTitle(year: number, month: number): string {
  return new Date(year, month, 1).toLocaleDateString('en-NG', {
    month: 'long',
    year: 'numeric',
  });
}

export function formatLockDate(date: Date): string {
  if (Number.isNaN(date.getTime())) return '';
  const calendarDate = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
  return formatReadableDate(calendarDate);
}

export function monthHasSelectableDay(year: number, month: number, min: Date, max: Date): boolean {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return (
    isSelectableLockDate(new Date(year, month, 1), min, max) ||
    isSelectableLockDate(new Date(year, month, lastDay), min, max)
  );
}
