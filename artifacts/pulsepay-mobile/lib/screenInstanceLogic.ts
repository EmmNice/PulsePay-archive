export const TRANSACTIONS_SECTION_ROUTES = ['/transactions', '/transaction-detail'] as const;

export const SUBSCRIPTIONS_SECTION_ROUTES = ['/subscriptions', '/subscription-detail'] as const;

export function isInsideScreen(prefixes: readonly string[], path: string): boolean {
  const clean = path.split('?')[0]!.replace(/\/+$/, '') || '/';
  return prefixes.some((prefix) => {
    const p = prefix.replace(/\/+$/, '') || '/';
    if (p === '/') return clean === '/';
    if (clean === p) return true;
    return clean.startsWith(`${p}/`);
  });
}

export function hasLeftScreen(
  prefixes: readonly string[],
  previous: string | null,
  next: string,
): boolean {
  if (previous === null) return false;
  return isInsideScreen(prefixes, previous) && !isInsideScreen(prefixes, next);
}
