/**
 * Screens Fin may offer to open, and the web routes they mean.
 *
 * The server sends an id such as `vault_auto_fund`, never a path, so it cannot steer the client to
 * an arbitrary route. Unknown ids resolve to null and nothing is rendered. Fin links to these screens
 * because auto-funding and recurring bills need the transaction PIN (and, for bills, KYC and fraud
 * checks). The web app has no `/vault/:id` route or Auto Fund UI, so every vault id maps to `/vault`.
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
  // No vault detail route or Auto Fund form on web.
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
