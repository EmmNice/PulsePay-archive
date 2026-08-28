/**
 * The break-glass super-admin identity, resolved in exactly one place.
 *
 * ## What was wrong
 *
 * Six separate role middlewares each began with the same line:
 *
 *     const SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || <a hardcoded id>;
 *     ...
 *     if (userId === SUPER_ADMIN_ID) return next();
 *
 * That short-circuit skips the database role check AND the admin OTP window
 * entirely — it is the single widest grant of authority in the system. It was
 * keyed on a **hardcoded identifier committed to the repository**, applied
 * whenever `ADMIN_USER_ID` was unset. A second copy in
 * `integrations/auth/storage.ts` used a *different* hardcoded value,
 * and `upsertUser` there writes `isAdmin`/`isSuperAdmin` for any
 * account whose id matches — so an OIDC subject claim equal to either literal
 * became a permanent super-admin.
 *
 * Duplicating the value six times also meant no single place to reason about, and
 * the two divergent defaults are direct evidence of that.
 *
 * ## What this does instead
 *
 * There is no default. The bypass exists only when an operator has explicitly set
 * `ADMIN_USER_ID`, which turns it from a standing backdoor into a deliberate
 * configuration choice. `isBootstrapSuperAdmin` returns false when the variable is
 * unset, so the DB role columns become the only route to super-admin on a
 * default deployment.
 *
 * The bypass is deliberately kept rather than deleted: it is how the platform
 * owner recovers if the role columns are wrong, and removing it could lock them
 * out of their own console. Every use is auditable via `bootstrapSuperAdminId`.
 */

/** The configured break-glass id, or null when none is configured. */
export function bootstrapSuperAdminId(): string | null {
  const raw = (process.env.ADMIN_USER_ID ?? "").trim();
  return raw.length > 0 ? raw : null;
}

/**
 * Whether `userId` is the configured break-glass super-admin.
 *
 * Returns false when `ADMIN_USER_ID` is unset — the case that previously fell
 * back to a hardcoded literal.
 */
export function isBootstrapSuperAdmin(userId: string | null | undefined): boolean {
  if (!userId) return false;
  const configured = bootstrapSuperAdminId();
  return configured !== null && userId === configured;
}
