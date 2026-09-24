import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EARLY_BREAK_RATE_COPY,
  LOCK_OPTIONS,
  payoutEtaLabel,
  pendingPayoutFor,
  pendingPayouts,
  toVaultPayout,
  toVaultPayouts,
  vaultStatus,
  withPendingPayouts,
  type VaultPayout,
} from '../vaultLogic';

const rawPending = {
  id: 7,
  vaultId: 3,
  vaultName: 'Rent Fund',
  gross: 10000,
  penalty: 250,
  net: 9750,
  status: 'pending',
  requestedAt: '2026-09-04T12:00:00.000Z',
  availableAt: '2026-09-04T12:30:00.000Z',
  holdMinutes: 30,
  minutesRemaining: 24,
  cancellable: true,
};

describe('reading a payout off the wire', () => {
  it('carries the gross, the penalty and the net separately', () => {
    const p = toVaultPayout(rawPending);
    expect(p).toMatchObject({ gross: 10000, penalty: 250, net: 9750 });
  });

  it('trusts the SERVER for cancellable, never the device clock', () => {
    expect(toVaultPayout({ ...rawPending, cancellable: false }).cancellable).toBe(false);
    expect(toVaultPayout({ ...rawPending, cancellable: undefined }).cancellable).toBe(false);
  });

  it('will not offer to cancel a payout that is no longer pending, whatever the flag says', () => {
    const credited = toVaultPayout({ ...rawPending, status: 'credited', cancellable: true });
    expect(credited.cancellable).toBe(false);
  });

  it('treats an unrecognised status as failed rather than pending', () => {
    expect(toVaultPayout({ ...rawPending, status: 'quantum' }).status).toBe('failed');
    expect(toVaultPayout({ ...rawPending, status: null }).status).toBe('failed');
  });

  it('survives a non-array payload instead of throwing on the vault screen', () => {
    expect(toVaultPayouts(null)).toEqual([]);
    expect(toVaultPayouts({ message: 'nope' })).toEqual([]);
  });

  it('never renders NaN for a missing money field', () => {
    const p = toVaultPayout({ id: 1, vaultId: 1 });
    expect(p.gross).toBe(0);
    expect(p.net).toBe(0);
    expect(p.minutesRemaining).toBe(0);
  });

  it('falls back to a 30-minute hold rather than 0 if the server omits it', () => {
    expect(toVaultPayout({ id: 1, vaultId: 1, status: 'pending' }).holdMinutes).toBe(30);
  });
});

describe('a vault with a withdrawal in flight', () => {
  const payouts: VaultPayout[] = [toVaultPayout(rawPending)];
  const vaults = [
    { id: 3, name: 'Rent Fund', balance: 0, target: 50000, status: 'broken' },
    { id: 4, name: 'Car Fund', balance: 2000, target: 9000, status: 'active' },
  ];

  it('reads as withdrawing, not as closed', () => {
    const [rent, car] = withPendingPayouts(vaults, payouts);
    expect(rent.status).toBe('withdrawing');
    expect(car.status).toBe('active');
  });

  it('leaves every vault alone when nothing is in flight', () => {
    expect(withPendingPayouts(vaults, [])).toEqual(vaults);
  });

  it('does not re-status a vault whose payout already settled', () => {
    const settled = [toVaultPayout({ ...rawPending, status: 'credited' })];
    expect(withPendingPayouts(vaults, settled)[0].status).toBe('broken');
  });

  it('does not re-status a vault whose payout was cancelled', () => {
    const cancelled = [toVaultPayout({ ...rawPending, status: 'cancelled' })];
    expect(withPendingPayouts(vaults, cancelled)[0].status).toBe('broken');
  });

  it('finds the in-flight payout for one vault and only that vault', () => {
    expect(pendingPayoutFor(payouts, 3)?.id).toBe(7);
    expect(pendingPayoutFor(payouts, 4)).toBeUndefined();
  });

  it('filters the list down to what is actually in flight', () => {
    const mixed = toVaultPayouts([
      rawPending,
      { ...rawPending, id: 8, status: 'credited' },
      { ...rawPending, id: 9, status: 'cancelled' },
    ]);
    expect(pendingPayouts(mixed).map((p) => p.id)).toEqual([7]);
  });

  it('still derives broken/completed/locked from the row when there is no payout', () => {
    expect(vaultStatus({ isBroken: true, isCompleted: true, isLocked: false })).toBe('broken');
    expect(vaultStatus({ isBroken: false, isCompleted: true, isLocked: false })).toBe('completed');
    expect(vaultStatus({ isBroken: false, isCompleted: false, isLocked: true })).toBe('locked');
    expect(vaultStatus({ isBroken: false, isCompleted: false, isLocked: false })).toBe('active');
  });
});

describe('the countdown copy', () => {
  it('names the minutes left', () => {
    expect(payoutEtaLabel({ minutesRemaining: 24 })).toBe('Arriving in about 24 minutes');
  });

  it('is singular at one minute', () => {
    expect(payoutEtaLabel({ minutesRemaining: 1 })).toBe('Arriving in about 1 minute');
  });

  it('says "Arriving now" — not "arrived" — once the hold has expired', () => {
    expect(payoutEtaLabel({ minutesRemaining: 0 })).toBe('Arriving now');
    expect(payoutEtaLabel({ minutesRemaining: -5 })).toBe('Arriving now');
  });
});

describe('creating a vault can actually lock it', () => {
  it('offers flexible plus six real lock periods', () => {
    expect(LOCK_OPTIONS.map((o) => o.days)).toEqual([0, 7, 14, 21, 30, 90, 180]);
  });

  it('keeps flexible as an explicit choice of zero, not an absent field', () => {
    expect(LOCK_OPTIONS[0]).toMatchObject({ days: 0 });
  });

  it('states the penalty rate from one shared constant', () => {
    expect(EARLY_BREAK_RATE_COPY).toBe('2.5%');
  });
});

describe('the screens wire it up', () => {
  const src = (p: string) =>
    readFileSync(join(__dirname, '..', '..', p), 'utf8')
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  const detail = src('app/vault-detail.tsx');
  const list = src('app/vault.tsx');
  const services = src('app/(tabs)/more.tsx');
  const create = src('app/vault-create.tsx');
  const item = src('components/VaultItem.tsx');

  it('the detail screen fetches payouts and can cancel one', () => {
    expect(detail).toMatch(/\/api\/vault\/payouts/);
    expect(detail).toMatch(/\/api\/vault\/payouts\/\$\{pending\.id\}\/cancel/);
  });

  it('the detail screen only shows Cancel when the server said it is cancellable', () => {
    expect(detail).toMatch(/pending\.cancellable \?/);
  });

  it('the withdraw flow is quoted by the server, with NO amount field', () => {
    expect(detail).toMatch(/withdraw-preview/);
    expect(detail, 'a withdraw amount input promises partial withdrawals we do not implement')
      .not.toMatch(/withdrawAmount|setWithdrawAmount/);
  });

  it('the withdraw confirmation cannot be tapped before the quote arrives', () => {
    expect(detail).toMatch(/disabled=\{!quote/);
  });

  it('the detail screen invalidates every query a vault movement changes', () => {
    for (const key of ['vault-payouts', 'vaults', 'wallet', 'transactions']) {
      expect(detail, `${key} is not invalidated`).toMatch(new RegExp(`queryKey: \\['${key}'\\]`));
    }
  });

  it('the vault list shows the countdown without needing a tap', () => {
    expect(list).toMatch(/withPendingPayouts/);
    expect(list).toMatch(/payoutEtaLabel/);
  });

  it('the vault list is NOT truncated, now that it has its own screen', () => {
    expect(list, 'a hub must show every vault').not.toMatch(/\.slice\(0, ?2\)/);
  });

  it('the Services tab no longer embeds the vault list', () => {
    expect(services).not.toMatch(/VaultItem/);
    expect(services).not.toMatch(/\/api\/vault/);
  });

  it('VaultItem actually reads vault.status', () => {
    expect(item).toMatch(/vault\.status/);
    expect(item).toMatch(/withdrawing/);
  });

  it('the create screen sends lockDays', () => {
    expect(create).toMatch(/lockDays/);
    expect(create).toMatch(/targetAmount: t, lockDays/);
  });
});
