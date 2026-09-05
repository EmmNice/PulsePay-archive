/**
 * Which failed requests may be sent a second time.
 *
 * ## The bug this exists for
 *
 * Biometric payment authorisation stopped working on every bill and every transfer:
 *
 *   1. `POST /api/auth/biometric/pin/authorize` redeems a single-use device token and
 *      returns its ROTATED replacement in the same response.
 *   2. It answers 401 on any refusal.
 *   3. The bearer-auth retry replayed any 401 — refresh, then send again.
 *
 * The first attempt spent the token; the retry arrived carrying a value the server had
 * already retired; and that second refusal was indistinguishable from "this credential has
 * been revoked", so the client un-enrolled the device. The customer passed Face ID, the
 * payment was refused, and afterwards the Face ID button stopped appearing at all.
 *
 * A money request is safe to replay because it carries an idempotency key. A rotating
 * credential cannot be given one — the value changing on every use IS the mechanism — so
 * the only correct answer is not to replay it.
 *
 * Pure, and imports nothing from react-native, so it is unit-testable. `lib/api.ts` cannot
 * be loaded under this project's Vitest; see lib/apiBase.ts for why.
 */

/**
 * Endpoints that must NEVER be sent twice for one user action.
 *
 * Each redeems a single-use credential and issues its replacement in the same response.
 *
 * Money endpoints are deliberately absent — they carry an idempotency key, which is exactly
 * what makes them replayable, and the retry exists for them.
 */
export const NON_REPLAYABLE_PATHS: readonly string[] = [
  // Redeems the payment-authorisation token and rotates it. This is the one that broke.
  '/api/auth/biometric/pin/authorize',
  // Redeems the quick-sign-in token and rotates it.
  '/api/auth/biometric/login',
  // Spends a session-resident WebAuthn challenge; a replay finds it already consumed.
  '/api/auth/webauthn/authorize/verify',
  // Rotates the refresh token. Presenting a spent one revokes the whole family.
  '/api/auth/refresh',
  // Mints a family; replaying would orphan the first against the per-user cap.
  '/api/auth/token',
];

/**
 * Whether a failed request may be sent a second time.
 *
 * Matched on the path only, so a query string cannot smuggle a request past the check.
 */
export function isReplayable(path: string): boolean {
  const withoutQuery = (path ?? '').split('?')[0];
  return !NON_REPLAYABLE_PATHS.includes(withoutQuery);
}

/**
 * Codes that mean "the session or access token was rejected", not "the credential you
 * presented is dead".
 *
 * The distinction is destructive to get wrong. A 401 carrying `ACCESS_TOKEN_EXPIRED` says
 * nothing about a biometric enrolment, and deleting the enrolment on one un-enrols the
 * device for a transient authentication problem — with no explanation the customer can see.
 */
export const SESSION_LEVEL_REJECTION_CODES = [
  'ACCESS_TOKEN_EXPIRED',
  'ACCESS_TOKEN_INVALID',
  'SESSION_REVOKED',
  'SESSION_IDLE_EXPIRED',
] as const;

/**
 * Was this failure about the session rather than about the credential presented?
 *
 * Anything without one of those codes is treated as a refusal of the credential itself,
 * which is the conservative direction: an unrecognised refusal still un-enrols, exactly as
 * before this guard existed.
 */
export function isSessionLevelRejection(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return (
    typeof code === 'string' &&
    (SESSION_LEVEL_REJECTION_CODES as readonly string[]).includes(code)
  );
}
