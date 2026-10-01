import type { Href } from 'expo-router';

/**
 * Whether a signed-in customer must set their transaction PIN before using the app.
 *
 * A customer could leave sign-up before choosing a PIN, sign in later, and land in the app as normal.
 * No money could move — the server refuses every payment from an account without a PIN — but nothing
 * sent them back to finish, so they met that refusal only at the last step of their first payment. A
 * PIN cleared by a forced reset (after a lockout, or a reported device compromise) behaved the same.
 *
 * Reads `pinReady` (a PIN exists and no reset is pending) and falls back to `hasPin` for an older
 * server that sends only that. If neither field is present, it does not trap the customer: the server
 * still refuses the payment either way.
 */
export function needsPinSetup(
  user: { pinReady?: boolean | null; hasPin?: boolean | null } | null | undefined,
): boolean {
  if (!user) return false;
  if (typeof user.pinReady === 'boolean') return !user.pinReady;
  if (typeof user.hasPin === 'boolean') return !user.hasPin;
  return false;
}

/** Where the gate sends them. `required=1` tells the screen there is no going back without a PIN. */
export const PIN_SETUP_REQUIRED_HREF = '/(auth)/pin-setup?required=1' as Href;
