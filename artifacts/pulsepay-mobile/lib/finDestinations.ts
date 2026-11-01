/**
 * Screens Fin may offer to open, and the routes they map to.
 *
 * The server sends an id such as `vault_auto_fund`, never a path, so it cannot steer the client to an
 * arbitrary route (as with `bannerDestinations.ts` and `NOTIFICATION_ROUTES`). Unknown ids resolve to
 * null and nothing is rendered. Fin cannot set up Auto Fund, which needs the PIN, so it links to the
 * Vault screen instead.
 */
import type { Href } from 'expo-router';

export type FinDestinationId =
  | 'vault_list'
  | 'vault_create'
  | 'vault_auto_fund'
  | 'subscriptions'
  | 'money_manager_salary';

/**
 * Sent with a Fin reply or action confirmation. It has no endpoint or body; tapping it only navigates.
 */
export interface FinDestination {
  destination: string;
  label: string;
  summary: string;
  /** Present for `vault_auto_fund`, which is meaningless without saying which Vault. */
  vaultId?: number;
  vaultName?: string;
}

/** Ids with no parameters. `vault_auto_fund` is handled separately because it needs an id. */
const SIMPLE_ROUTES: Readonly<Record<string, Href>> = {
  vault_list: '/vault',
  vault_create: '/vault-create',
  subscriptions: '/subscriptions',
  money_manager_salary: '/money-manager/salary',
};

/**
 * Turn a server-offered destination into something `router.push` accepts, or null.
 * `vault_auto_fund` passes `mode: 'auto-fund'` so `vault-detail` opens the Auto Fund step. Without a
 * valid `vaultId` it falls back to the Vault list.
 */
export function resolveFinDestination(destination: FinDestination | null | undefined): Href | null {
  if (!destination) return null;

  const id = destination.destination;

  if (id === 'vault_auto_fund') {
    const vaultId = Number(destination.vaultId);
    if (!Number.isInteger(vaultId) || vaultId <= 0) return SIMPLE_ROUTES.vault_list ?? null;
    return {
      pathname: '/vault-detail',
      params: { id: String(vaultId), mode: 'auto-fund' },
    } as Href;
  }

  return SIMPLE_ROUTES[id] ?? null;
}

/** True when this destination is something the app knows how to open. */
export function isRenderableFinDestination(
  destination: FinDestination | null | undefined,
): boolean {
  return resolveFinDestination(destination) !== null;
}

export function knownFinDestinationIds(): string[] {
  return [...Object.keys(SIMPLE_ROUTES), 'vault_auto_fund'];
}
