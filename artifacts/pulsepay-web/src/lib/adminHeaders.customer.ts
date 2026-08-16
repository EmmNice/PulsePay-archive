/**
 * The customer build's stand-in for the admin header provider.
 *
 * The customer application never calls an admin endpoint, so it has no admin bearer
 * token and no reason to carry the code that would attach one. `@admin-headers`
 * resolves here for the customer build (see vite.config.ts), which keeps the real
 * implementation — and with it the `X-Admin-Token` header name and the
 * `sessionStorage` read — out of the customer bundle altogether rather than merely
 * out of its execution path.
 *
 * Returning a fresh empty object rather than a shared constant, so no caller can
 * mutate a value another caller then spreads.
 */
export function adminHeadersFor(_url: string): Record<string, string> {
  return {};
}
