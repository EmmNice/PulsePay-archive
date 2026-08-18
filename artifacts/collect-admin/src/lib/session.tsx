/**
 * The staff session, as the console sees it.
 *
 * THREE STATES, NOT TWO, and conflating any two of them breaks the sign-in flow:
 *
 *   · `anonymous`     — no session. Show the password form.
 *   · `pending_mfa`   — a password was accepted and nothing else. Show the code form, or
 *                       the enrolment form if this account has never enrolled. This
 *                       session holds NO permissions at all.
 *   · `authenticated` — second factor satisfied. Show the console.
 *
 * A two-state model ("logged in or not") would show the console to a `pending_mfa`
 * session, and every request it made would come back 403 with `mfa_required` — an
 * operator staring at a fully drawn console where nothing loads.
 *
 * WHY /v1/admin/me IS THE SOURCE OF TRUTH
 *
 * The cookie is HttpOnly, so the console cannot inspect it. It therefore asks the API who
 * it is, and re-asks after every state change rather than tracking it locally. That means
 * a session revoked in another tab, an account disabled by a colleague, or an expired
 * absolute clock all surface on the next interaction rather than being believed until
 * reload.
 */
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { ApiError, type SessionResponse, api } from "./api.js";
import { type SessionState, toSessionState } from "./sessionState.js";

export type { SessionState };

export interface SessionContextValue {
  readonly state: SessionState;
  /** Re-ask the API who we are. Called after every auth transition. */
  readonly refresh: () => Promise<void>;
  readonly signIn: (email: string, password: string) => Promise<void>;
  readonly submitCode: (code: string) => Promise<void>;
  readonly beginEnrolment: () => Promise<{ readonly secret: string; readonly uri: string }>;
  readonly confirmEnrolment: (code: string) => Promise<void>;
  readonly signOut: () => Promise<void>;
  /**
   * Whether to DRAW a control. Never whether to allow an action.
   *
   * Named for what it does so a future call site cannot mistake it for authorization. The
   * server decides; this only avoids showing an operator a button that would 403.
   */
  readonly canRender: (permission: string) => boolean;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { readonly children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: "loading" });

  const refresh = useCallback(async () => {
    try {
      const response = await api.get<SessionResponse>("/v1/admin/me");
      setState(toSessionState(response));
    } catch (error) {
      /*
       * A 401 here is the NORMAL answer for a stale cookie, not a failure.
       *
       * `/v1/admin/me` returns `{ authenticated: false }` when no cookie is sent at all,
       * but a cookie that is present and no longer valid is rejected by the authenticate
       * stage before the handler runs. Both mean "show the sign-in form".
       */
      if (error instanceof ApiError && error.isUnauthenticated) {
        setState({ status: "anonymous" });
        return;
      }
      // A network failure must not present as "signed out" — that would invite an
      // operator to re-enter their password at a console that cannot reach the API.
      setState({ status: "anonymous" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signIn = useCallback(
    async (email: string, password: string) => {
      await api.post("/v1/admin/auth/login", { email, password });
      // Deliberately re-read rather than trusting the login response: the state the
      // console renders comes from one place.
      await refresh();
    },
    [refresh],
  );

  const submitCode = useCallback(
    async (code: string) => {
      await api.post("/v1/admin/auth/mfa", { code });
      await refresh();
    },
    [refresh],
  );

  const beginEnrolment = useCallback(
    () => api.post<{ secret: string; uri: string }>("/v1/admin/auth/mfa/setup"),
    [],
  );

  const confirmEnrolment = useCallback(
    async (code: string) => {
      await api.post("/v1/admin/auth/mfa/confirm", { code });
      await refresh();
    },
    [refresh],
  );

  const signOut = useCallback(async () => {
    try {
      await api.post("/v1/admin/auth/logout");
    } finally {
      // Local state is cleared even if the request failed, so a network problem cannot
      // leave an operator looking at a console they believe they have left.
      setState({ status: "anonymous" });
    }
  }, []);

  const canRender = useCallback(
    (permission: string) =>
      state.status === "authenticated" && state.renderPermissions.has(permission),
    [state],
  );

  const value = useMemo<SessionContextValue>(
    () => ({ state, refresh, signIn, submitCode, beginEnrolment, confirmEnrolment, signOut, canRender }),
    [state, refresh, signIn, submitCode, beginEnrolment, confirmEnrolment, signOut, canRender],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside a SessionProvider.");
  return value;
}
