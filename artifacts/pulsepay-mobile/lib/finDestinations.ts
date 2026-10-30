/**
 * Screens Fin may offer to open, and the routes they mean.
 *
 * ## Why the server does not just send a path
 *
 * It sends `vault_auto_fund` and this file decides that means `/vault-detail`. The same shape as
 * `bannerDestinations.ts` and `NOTIFICATION_ROUTES`, and for the same reason: a server that hands the
 * client a path to follow is a server that can be made to hand it any path. Fin's actions were
 * reshaped to remove exactly that — the client no longer chooses what an action does — and a
 * navigation payload must not reintroduce it through the back door.
 *
 * Default-deny. An id not in this map resolves to null and nothing is rendered.
 *
 * ## Why this exists at all
 *
 * Fin opens a Vault with a name and a target. It cannot set up the money going in automatically —
 * that needs the transaction PIN, so it lives on the Vault screen. Rather than telling a customer to
 * go and find that screen, the reply carries one thing to tap that lands them on it.
 */
import type { Href } from 'expo-router';

export type FinDestinationId =
  | 'vault_list'
  | 'vault_create'
  | 'vault_auto_fund'
  | 'subscriptions'
  | 'money_manager_salary';

/**
 * What the server sends alongside a Fin reply, or on an action confirmation.
 *
 * Note what is absent: no endpoint, no method, no body. Tapping this performs no request — it changes
 * which screen the customer is looking at.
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
 *
 * `vault_auto_fund` carries `mode: 'auto-fund'`, which `vault-detail` reads to open the automatic
 * saving step directly instead of landing the customer on the detail view to find it themselves.
 * Without a usable `vaultId` it degrades to the Vault list rather than pushing a detail screen with
 * no id — a modal that opens onto an error is worse than one extra tap.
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
