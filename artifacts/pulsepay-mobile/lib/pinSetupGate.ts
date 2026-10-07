/**
 * Whether a customer needs to create or reset their transaction PIN before authorising a
 * transaction. This is intentionally not a registration gate: customers may browse PulsePay and
 * receive an account number without a PIN, then create one when they first choose to move money.
 *
 * `pinReady` is authoritative because it is false during a forced reset even if an old hash remains.
 * `hasPin` is the compatibility fallback for older API responses. Missing state never traps the
 * customer; the server still refuses an unauthorised transaction.
 */
export function needsPinSetup(
  user: { pinReady?: boolean | null; hasPin?: boolean | null } | null | undefined,
): boolean {
  if (!user) return false;
  if (typeof user.pinReady === 'boolean') return !user.pinReady;
  if (typeof user.hasPin === 'boolean') return !user.hasPin;
  return false;
}
