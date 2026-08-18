/**
 * Mapping the API's session response onto the three states the console renders.
 *
 * A pure module, separate from the React provider, so the mapping can be tested
 * exhaustively without a DOM. That matters more here than it sounds: getting this wrong in
 * one direction shows the console to a half-authenticated session (every request then 403s
 * and the operator sees a fully drawn console where nothing loads), and getting it wrong in
 * the other locks out a legitimately signed-in operator.
 */
import type { SessionResponse, StaffRole } from "./api.js";

export type SessionState =
  | { readonly status: "loading" }
  | { readonly status: "anonymous" }
  | {
      readonly status: "pending_mfa";
      /** True when this account has never enrolled and must do so before proceeding. */
      readonly enrolmentRequired: boolean;
      readonly role: StaffRole | null;
    }
  | {
      readonly status: "authenticated";
      readonly staff: NonNullable<SessionResponse["staff"]>;
      /** RENDERING ONLY. Every endpoint re-checks server-side. */
      readonly renderPermissions: ReadonlySet<string>;
      readonly expiresAt: string;
    };

export function toSessionState(response: SessionResponse): SessionState {
  if (!response.authenticated) return { status: "anonymous" };

  const mfa = response.mfa;

  /*
   * MFA IS CHECKED BEFORE ANYTHING ELSE, and the absence of the `mfa` object is treated as
   * unsatisfied rather than as satisfied.
   *
   * Failing closed here is the whole point: a malformed or older response that omitted the
   * field must land in `pending_mfa`, where the console shows a code form, rather than in
   * `authenticated`, where it would show a console the server will refuse to serve.
   */
  if (!mfa?.satisfied) {
    return {
      status: "pending_mfa",
      enrolmentRequired: mfa?.enrolled !== true,
      role: response.staff?.role ?? null,
    };
  }

  /*
   * Authenticated but with no staff record is incoherent — the API always sends one
   * alongside `authenticated: true`. Treated as anonymous rather than crashing the console
   * or rendering a shell with no identity in the top bar.
   */
  if (!response.staff) return { status: "anonymous" };

  return {
    status: "authenticated",
    staff: response.staff,
    // Permissions are absent rather than empty in some error paths; an empty set renders a
    // console with no navigation, which is the correct conservative outcome.
    renderPermissions: new Set(response.permissions ?? []),
    expiresAt: response.session?.expiresAt ?? "",
  };
}
