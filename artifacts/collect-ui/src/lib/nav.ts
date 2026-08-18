/**
 * Navigation helpers.
 *
 * Pure, so the "which nav item is current" decision — which drives `aria-current`, the only
 * reliable non-visual signal of where the user is — can be tested without a router or a DOM.
 */

/**
 * Whether a nav item represents the current page.
 *
 * Exact match for the root, prefix match otherwise, so `/payments/pay_123` still highlights
 * "Payments". The root is special-cased because a plain prefix match on `/` matches every
 * route and would light up every item at once.
 */
export function isActive(currentPath: string, href: string): boolean {
  if (href === "/") return currentPath === "/";
  return currentPath === href || currentPath.startsWith(`${href}/`);
}
