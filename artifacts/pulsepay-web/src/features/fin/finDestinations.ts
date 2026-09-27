/**
 * Screens Fin may offer to open, and the web routes they mean.
 *
 * ## Why the server does not just send a path
 *
 * It sends `vault_auto_fund` and this file decides what that means. A server that hands the client a
 * path to follow is a server that can be made to hand it any path — Fin's actions were reshaped to
 * remove exactly that, and a navigation payload must not put it back. Default-deny: an id not in this
 * map resolves to null and nothing is rendered.
 *
 * ## Why this exists
 *
 * Fin opens a Vault with a name and a target, and it can set a budget, remember a figure and remove a
 * goal. It cannot set up money going into a Vault automatically, and it cannot create a recurring TV
 * or electricity bill: both are standing instructions to move money, both need the transaction PIN,
 * and the second also needs KYC, compliance and fraud checks Fin does not reproduce. So Fin hands the
 * customer a link to the screen that does it, rather than telling them to go and find it.
 *
 * ## Why the web map is coarser than the mobile one
 *
 * There is no `/vault/:id` route in the web app and no Auto Fund UI on it at all — `pages/Vault.tsx`
 * only touches auto-fund to invalidate a cache. So every vault destination resolves to `/vault`,
 * which is the deepest honest answer here. Sending `vault_auto_fund` to a route that cannot show an
 * Auto Fund form would land the customer somewhere that does not contain what they were promised.
 */
export interface FinDestination {
  destination: string;
  label: string;
  summary: string;
  vaultId?: number;
  vaultName?: string;
}

const ROUTES: Readonly<Record<string, string>> = {
  vault_list: "/vault",
  vault_create: "/vault",
  // No vault detail route and no Auto Fund form on web. See the note above.
  vault_auto_fund: "/vault",
  subscriptions: "/subscriptions",
};

export function resolveFinDestination(
  destination: FinDestination | null | undefined,
): string | null {
  if (!destination) return null;
  return ROUTES[destination.destination] ?? null;
}

export function isRenderableFinDestination(
  destination: FinDestination | null | undefined,
): boolean {
  return resolveFinDestination(destination) !== null;
}

export function knownFinDestinationIds(): string[] {
  return Object.keys(ROUTES);
}
