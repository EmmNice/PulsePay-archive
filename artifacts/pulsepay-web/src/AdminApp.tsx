import { Component, lazy, Suspense, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Route, Switch } from "wouter";
import { QueryClientProvider } from "@tanstack/react-query";

import { API_BASE, queryClient } from "./lib/queryClient";
import { ThemeProvider } from "@/hooks/use-theme";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import { ADMIN_THEME_KEY } from "@/lib/storageKeys";

/**
 * The admin console, as its own application.
 *
 * ## Why this is a separate entry point
 *
 * The console and the customer app used to be one React bundle, with a single
 * build-time flag deciding what `/` rendered. That had three consequences, and the
 * first one is the reason this file exists:
 *
 *   1. **Every customer downloaded the admin console.** Not just its route table —
 *      `Admin.tsx` is around five thousand lines, and it was reachable from the
 *      customer bundle's module graph. Lazy-loading kept it out of the initial
 *      chunk, not out of the deployment: the code was sitting on the customer
 *      origin, fetchable by anyone who guessed the chunk name.
 *   2. **The customer origin had to special-case `/admin`** to avoid rendering it,
 *      and that special case was itself a signal. `/admin` answered a bare 404
 *      while every other unknown path answered the app shell, so a scanner could
 *      tell the two apart and conclude an admin surface existed.
 *   3. **One flag was load-bearing for the separation.** Setting it on the wrong
 *      deployment published the internal console on the public customer domain,
 *      which is exactly what happened.
 *
 * Two entry points fix all three at once. The customer bundle has no path through
 * its import graph to any admin module, so the code is not merely deferred, it is
 * absent. `/admin` on the customer origin now falls through to the customer
 * `NotFound`, identical to any other unknown route. And which app a deployment is
 * follows from which entry it built, not from a runtime branch.
 *
 * ## What is deliberately NOT here
 *
 * No `PushSubscriber`, no app-lock, no `AccountLockedModal`, no onboarding gate.
 * Those are customer concerns — push subscriptions and the PIN lock belong to a
 * wallet, not to a back office — and pulling them in would put customer code back
 * into the admin bundle, which is the mirror image of the problem being fixed.
 *
 * The authentication boundary is untouched: `AdminProtectedRoute` still probes
 * `/api/admin/session`, and the server still requires the `pulse_admin_session`
 * capability cookie alongside the customer session, naming the same person, plus a
 * verified second factor.
 */

const Admin = lazy(() => import("@/pages/Admin"));
const AdminLogin = lazy(() => import("@/pages/AdminLogin"));
const AcceptAdminInvite = lazy(() => import("@/pages/AcceptAdminInvite"));

/**
 * A deliberately plain error boundary.
 *
 * The customer app's boundary offers "go to your dashboard" and is written for a
 * member of the public. Neither applies here, and importing it would couple the two
 * bundles for the sake of some markup.
 */
class AdminErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error("[PulsePay Admin] render exception:", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[#0a0a12] p-6 text-center"
        aria-live="assertive"
      >
        <h1 className="text-lg font-semibold text-white">Console error</h1>
        <p className="max-w-sm text-sm text-white/60">
          The admin console hit an unexpected error. Reload to continue; the details
          are in the browser console.
        </p>
        <button
          onClick={() => window.location.reload()}
          className="rounded-lg bg-white/10 px-5 py-2.5 text-sm font-semibold text-white hover:bg-white/20"
        >
          Reload
        </button>
      </div>
    );
  }
}

function AdminRouteFallback() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0a0a12]" role="status">
      <span className="sr-only">Loading</span>
      <span
        className="h-8 w-8 animate-spin rounded-full border-b-2 border-primary"
        aria-hidden="true"
      />
    </div>
  );
}

/**
 * Gate for the console itself.
 *
 * Moved here verbatim from the shared app. It asks the server whether this visitor
 * holds a verified admin session rather than trusting anything local: the session
 * cookie can be dropped on a cross-origin request, and the in-memory store is lost
 * on a container restart, so `/api/admin/session` is the only answer worth having.
 */
/**
 * Clear every admin credential and return to the login.
 *
 * Extracted so the two ways a session can end — denied on mount, and expiring while the console
 * is open — cannot drift. Duplicating it is how one path ends up forgetting to drop the bearer
 * token, which would leave a usable credential in storage after access was refused.
 */
function endAdminSession(): void {
  try {
    sessionStorage.removeItem("staffAccountId");
    sessionStorage.removeItem("staffToken");
    sessionStorage.removeItem("staffChallenge");
    // Pre-cutover copies, for anyone upgrading from an older build.
    sessionStorage.removeItem("adminUserId");
    sessionStorage.removeItem("adminToken");
    sessionStorage.removeItem("adminChallenge");
    localStorage.removeItem("adminUserId");
    localStorage.removeItem("adminToken");
  } catch {
    /* storage unavailable — nothing to clear */
  }
  window.location.replace("/admin-login");
}

function AdminProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const [adminState, setAdminState] = useState<"checking" | "ok" | "denied">("checking");

  useEffect(() => {
    let cancelled = false;
    /*
     * No `?userId=` parameter. That route had no authentication, so passing an id
     * made it an oracle for "is this id an admin" against any id at all.
     *
     * The bearer token is sent because the console is cross-origin to the API, where
     * Safari blocks the third-party cookie. It is an HMAC the server signed.
     */
    const staffToken = sessionStorage.getItem("staffToken") || "";
    fetch(`${API_BASE}/api/staff/auth/session`, {
      credentials: "include",
      headers: staffToken ? { "X-Staff-Token": staffToken } : {},
    })
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled) setAdminState(data.staff ? "ok" : "denied");
      })
      .catch(() => {
        if (!cancelled) setAdminState("denied");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (adminState !== "denied") return;
    endAdminSession();
  }, [adminState]);

  /*
   * ── The session can also end while the console is already open ────────────────
   *
   * The check above runs once, on mount. Without this listener a session that lapses afterwards
   * left the console fully rendered and completely non-functional: each panel failed on its own
   * with its own wording, and nothing said the session had ended. An operator lost most of an
   * hour to that on the security queue, trying filters against a server that was replying
   * "Sign in through the admin console to continue" to every request.
   *
   * `queryClient.ts` broadcasts `adminSessionExpired` the moment any admin call comes back with
   * `ADMIN_2FA_REQUIRED`, so the FIRST failing request ends the session properly instead of the
   * operator inferring it from a dozen broken panels.
   */
  useEffect(() => {
    const onExpired = () => endAdminSession();
    window.addEventListener("adminSessionExpired", onExpired);
    return () => window.removeEventListener("adminSessionExpired", onExpired);
  }, []);

  if (adminState === "checking" || adminState === "denied") {
    return <AdminRouteFallback />;
  }

  return <Component />;
}

function AdminRouter() {
  return (
    <Suspense fallback={<AdminRouteFallback />}>
      <Switch>
        {/*
          `/` renders the sign-in form rather than redirecting to `/admin-login`.
          A redirect is observable, and it told anyone who loaded the root of this
          deployment that an admin console lives here before they had authenticated
          for anything.
        */}
        <Route path="/" component={AdminLogin} />
        <Route path="/admin-login" component={AdminLogin} />
        <Route path="/admin/accept-invite" component={AcceptAdminInvite} />
        <Route path="/admin">
          <AdminProtectedRoute component={Admin} />
        </Route>
        {/*
          Everything else, including any other /admin/* path, is Not Found. There is
          no customer app on this origin to fall through to.
        */}
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

function AdminApp() {
  return (
    <AdminErrorBoundary>
      <ThemeProvider defaultTheme="light" storageKey={ADMIN_THEME_KEY}>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <Toaster />
            <AdminRouter />
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </AdminErrorBoundary>
  );
}

export default AdminApp;
