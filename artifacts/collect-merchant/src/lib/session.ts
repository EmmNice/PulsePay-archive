/**
 * Session state — which screen the dashboard shows, and what the signed-in user may do.
 *
 * Pure functions over the API's own responses, so the routing decision that gates the
 * entire app is testable without a browser. The backend is the authority; this only
 * decides what to render, and it renders conservatively: a session that has not completed
 * its second factor is treated as unable to do anything, exactly as `/v1/me` reports
 * (empty permissions until MFA is satisfied).
 */

/** The `/v1/me` shape. Mirrors the backend's `meRoute`. */
export interface Me {
  readonly businessId: number;
  readonly email: string;
  readonly role: string;
  readonly mfaSatisfied: boolean;
  readonly mfaEnrolled: boolean;
  readonly mfaRequired: boolean;
  readonly liveEnabled: boolean;
  readonly permissions: readonly string[];
}

export type SessionView =
  | "loading"
  | "signed_out"
  /** Password accepted, second factor still needed. */
  | "mfa_required"
  /** Password accepted, but this role must enrol a second factor first. */
  | "mfa_enrolment_required"
  | "signed_in";

/**
 * What to show given the current `/v1/me`, or null when not signed in.
 *
 * A session that is not MFA-satisfied never resolves to `signed_in`, so the dashboard
 * cannot be rendered for a half-authenticated session — the same line the backend draws by
 * returning no permissions until the second factor completes.
 */
export function viewFromMe(me: Me | null): SessionView {
  if (!me) return "signed_out";
  if (me.mfaSatisfied) return "signed_in";
  return me.mfaEnrolled ? "mfa_required" : "mfa_enrolment_required";
}

/** The login response's `status`, mapped to a view. */
export function viewFromLoginStatus(status: string): SessionView {
  switch (status) {
    case "authenticated":
      return "signed_in";
    case "mfa_required":
      return "mfa_required";
    case "mfa_enrollment_required":
      return "mfa_enrolment_required";
    default:
      // business_selection_required and anything unexpected keep the user on the sign-in
      // screen, which is where the selection UI lives.
      return "signed_out";
  }
}

/**
 * Whether the signed-in user holds a permission, for showing or hiding a control.
 *
 * FOR RENDERING ONLY. The server enforces every permission on the route regardless of what
 * the dashboard shows — hiding a button a user cannot use is courtesy, not security. A
 * half-authenticated session has no permissions, so this is false for everything until MFA
 * completes.
 */
export function can(me: Me | null, permission: string): boolean {
  if (!me || !me.mfaSatisfied) return false;
  return me.permissions.includes(permission);
}

/**
 * Whether the user may reach the developer section at all.
 *
 * Managing keys and webhooks is a developer/admin/owner capability. Showing the section to
 * someone who cannot use any of it is a dead end, so the nav hides it.
 */
export function canUseDeveloperTools(me: Me | null): boolean {
  return can(me, "api_keys:read") || can(me, "webhooks:read");
}
