import { Switch, Route, Redirect, useLocation } from "wouter";
import { queryClient, API_BASE } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";

// Eagerly loaded: the landing page and the auth screens are the first paint
// for an unauthenticated visitor, so lazy-loading them would only add a
// round-trip before anything appears.
import NotFound from "@/pages/not-found";
import Home from "@/pages/Home";
import Login from "@/pages/Login";
import Signup from "@/pages/Signup";

// Every other route is a separate chunk, fetched on first navigation.
// This keeps Admin.tsx (~5,000 lines) and the charting library out of the
// bundle a customer downloads to reach their dashboard.
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const Transactions = lazy(() => import("@/pages/Transactions"));
const Subscriptions = lazy(() => import("@/pages/Subscriptions"));
const Airtime = lazy(() => import("@/pages/Airtime"));
const DataTopup = lazy(() => import("@/pages/DataTopup"));
const Electricity = lazy(() => import("@/pages/Electricity"));
const CableTV = lazy(() => import("@/pages/CableTV"));
const Support = lazy(() => import("@/pages/Support"));
const TicketDetail = lazy(() => import("@/pages/TicketDetail"));
const ReportTransactionIssue = lazy(() => import("@/pages/ReportTransactionIssue"));
const AddFunds = lazy(() => import("@/pages/AddFunds"));
const Admin = lazy(() => import("@/pages/Admin"));
const AdminLogin = lazy(() => import("@/pages/AdminLogin"));
const AcceptAdminInvite = lazy(() => import("@/pages/AcceptAdminInvite"));
const Profile = lazy(() => import("@/pages/Profile"));
const ForgotPassword = lazy(() => import("@/pages/ForgotPassword"));
const ResetPassword = lazy(() => import("@/pages/ResetPassword"));
const Privacy = lazy(() => import("@/pages/Privacy"));
const Terms = lazy(() => import("@/pages/Terms"));
const Transfer = lazy(() => import("@/pages/Transfer"));
const VirtualCards = lazy(() => import("@/pages/VirtualCards"));
const Vault = lazy(() => import("@/pages/Vault"));
const FundWallet = lazy(() => import("@/pages/FundWallet"));
const KYC = lazy(() => import("@/pages/KYC"));
const Onboarding = lazy(() => import("@/pages/Onboarding"));
const Settings = lazy(() => import("@/pages/Settings"));
const Fin = lazy(() => import("@/pages/MoneyAI"));
const TransactionDetails = lazy(() => import("@/pages/TransactionDetails"));
const MoneyPage = lazy(() => import("@/pages/Money"));
const Payments = lazy(() => import("@/pages/Payments"));
const Services = lazy(() => import("@/pages/Services"));
const Rewards = lazy(() => import("@/pages/Rewards"));
const Account = lazy(() => import("@/pages/Account"));
const SecurityCenter = lazy(() => import("@/pages/SecurityCenter"));
const NotificationsPage = lazy(() => import("@/pages/Notifications"));
const Demo = lazy(() => import("@/pages/Demo"));
const Features = lazy(() => import("@/pages/Features"));
const HowItWorks = lazy(() => import("@/pages/HowItWorks"));
const SecurityPage = lazy(() => import("@/pages/Security"));
const FAQ = lazy(() => import("@/pages/FAQ"));
const Contact = lazy(() => import("@/pages/Contact"));

import { useAuth } from "@/hooks/use-auth";
import { useEffect, useState, useRef, useCallback, Component, lazy, Suspense } from "react";
import type { ReactNode } from "react";
import { ThemeProvider } from "@/hooks/use-theme";
import { AccountLockedModal } from "@/components/AccountLockedModal";
import { ShieldCheck, Loader2, Eye, EyeOff, LogOut, Pencil } from "lucide-react";

import { useToast } from "@/hooks/use-toast";
import {
  LOCK_MODE_CHANGED_EVENT,
  LOCK_MODE_STORAGE_KEY,
  clearBackgrounded,
  lockAfterMs,
  markBackgrounded,
  readBackgroundedAt,
  readLockMode,
  readPersistedLock,
  shouldLockAfterBackground,
  writePersistedLock,
} from "@/features/security/lockPolicy";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error("[PulsePay ErrorBoundary] Caught render exception:", error, info.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <div
          className="select-none flex flex-col items-center justify-center min-h-screen bg-muted dark:bg-background p-6"
          aria-live="assertive"
        >
          <div className="w-full max-w-sm mx-auto flex flex-col items-center gap-5 text-center">
            {/* Neutral icon — shield with subtle exclamation */}
            <div className="relative flex items-center justify-center w-20 h-20">
              <div className="absolute inset-0 rounded-full bg-muted dark:bg-muted/70" />
              <svg
                className="relative w-9 h-9 text-muted-foreground"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>

            <div className="space-y-2">
              <h1 className="text-xl font-bold text-foreground tracking-tight">
                Something went wrong
              </h1>
              <p className="text-sm text-muted-foreground leading-relaxed max-w-xs mx-auto">
                We encountered an unexpected issue while loading this view.
                Please try refreshing or come back shortly.
              </p>
            </div>

            <div className="flex flex-col gap-2.5 w-full">
              <button
                onClick={() => { this.setState({ error: null }); window.history.back(); }}
                className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl border border-border bg-card text-foreground text-sm font-semibold hover:bg-muted active:scale-[0.97] transition-all"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>
                </svg>
                Go Back
              </button>
              <button
                onClick={() => { this.setState({ error: null }); window.location.href = "/dashboard"; }}
                className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-foreground text-background text-sm font-semibold hover:opacity-85 active:scale-[0.97] transition-all shadow-sm"
              >
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                  <path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                  <path d="M3 21v-5h5" />
                </svg>
                Go to Dashboard
              </button>
            </div>

            <p className="text-caption text-muted-foreground mt-1">
              If the problem persists, please contact support.
            </p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// ── App Lock ─────────────────────────────────────────────────────────────────
// The policy — options, storage keys, and the elapsed-time rule — lives in
// features/security/lockPolicy.ts, imported by both this gate and the settings
// screen. It used to be duplicated: the screen owned the option list, this file
// re-read the storage key as a bare literal and kept its own mode-to-ms mapping,
// and nothing made the two agree.

type Props = { onUnlocked: () => void; user?: Record<string, any> | null };

function useAppLock() {
  const [isLocked, setIsLocked] = useState(readPersistedLock);
  const bgTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lock = useCallback(() => {
    writePersistedLock(true);
    setIsLocked(true);
  }, []);

  const unlock = useCallback(() => {
    writePersistedLock(false);
    clearBackgrounded();
    setIsLocked(false);
  }, []);

  useEffect(() => {
    let mode = readLockMode();

    function clearTimer() {
      if (bgTimer.current) {
        clearTimeout(bgTimer.current);
        bgTimer.current = null;
      }
    }

    /**
     * Decide from the PERSISTED timestamp, never from an in-memory one.
     *
     * This is what makes the timed modes real. The previous implementation held
     * the background time in a `useRef`, so it died with the page: background the
     * app, close the tab, come back an hour later, and there was nothing left to
     * compare against — the app opened unlocked. "After 30 minutes" protected the
     * customer only while the page stayed loaded, i.e. only when they had not
     * actually gone anywhere.
     */
    function evaluate() {
      if (
        shouldLockAfterBackground({
          mode,
          backgroundedAt: readBackgroundedAt(),
          now: Date.now(),
        })
      ) {
        lock();
      }
    }

    function onHidden() {
      if (mode === "never") return;
      markBackgrounded();
      if (lockAfterMs(mode) === 0) {
        lock();
        return;
      }
      // A timer covers the case where the tab stays alive in the background. It
      // is a convenience, not the mechanism: browsers throttle or suspend
      // background timers freely, which is exactly why `evaluate()` re-derives
      // the decision from wall-clock time on return.
      clearTimer();
      bgTimer.current = setTimeout(lock, lockAfterMs(mode) ?? 0);
    }

    function onVisible() {
      clearTimer();
      evaluate();
    }

    function onVisibility() {
      if (document.visibilityState === "hidden") onHidden();
      else onVisible();
    }

    // `pagehide` fires on navigations and tab close where `visibilitychange`
    // may not, notably on iOS Safari. Without it the timestamp is never written
    // for a customer who closes the tab directly, and the elapsed-time check has
    // nothing to read on their return.
    function onPageHide() {
      onHidden();
    }

    function onModeChanged() {
      mode = readLockMode();
      // Switching to a stricter mode should apply to time already spent away,
      // rather than starting the clock again.
      clearTimer();
      evaluate();
    }

    // Evaluate once on mount: this is the path that catches "closed the tab and
    // came back later", where no visibility transition ever happens in this
    // page's lifetime.
    evaluate();

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener(LOCK_MODE_CHANGED_EVENT, onModeChanged);
    // Another tab changing the preference should not leave this one on the old
    // policy.
    function onStorage(e: StorageEvent) {
      if (e.key === LOCK_MODE_STORAGE_KEY) onModeChanged();
    }
    window.addEventListener("storage", onStorage);

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener(LOCK_MODE_CHANGED_EVENT, onModeChanged);
      window.removeEventListener("storage", onStorage);
      clearTimer();
    };
  }, [lock]);

  return { isLocked, unlock };
}

function AppLockScreen({ onUnlocked, user }: Props) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const { logout } = useAuth();

  /*
   * Biometric unlock is deliberately not offered here.
   *
   * What used to run was a WebAuthn assertion with `allowCredentials: []`, a
   * challenge generated in the browser, and `return !!credential` — the result
   * was never sent anywhere. Three things follow. The challenge proves nothing,
   * because whoever generated it also judged the answer. The assertion is not
   * bound to the signed-in account, so any platform passkey for this origin
   * unlocks whoever's session the tab holds. And PulsePay never registers a
   * credential — `navigator.credentials.create` appears nowhere in the codebase
   * — so the only passkeys this could ever match are ones some other flow left
   * on the device.
   *
   * The Security centre's own stated principle is that showing a protection the
   * customer does not have is worse than omitting it. Real Face ID / fingerprint
   * belongs in the native apps, where the platform keystore does the binding, or
   * behind server-side WebAuthn registration and assertion verification. Until
   * one of those exists, the lock screen asks for the password, which is checked
   * by the server.
   */

  async function handlePasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!password.trim() || loading) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${API_BASE}/api/auth/verify-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
        credentials: "include",
      });
      const data = await res.json();
      if (res.status === 401 && data.message?.includes("Session expired")) {
        // Session expired - redirect to login
        window.location.replace("/login");
        return;
      }
      if (data.valid) {
        onUnlocked();
        return;
      }
      setError(data.message || "Incorrect password. Please try again.");
      setPassword("");
    } catch (e: any) {
      setError(e?.message || "Could not verify. Check your connection.");
      setPassword("");
    }
    setLoading(false);
  }

  const firstName = user?.firstName || "there";
  const avatarUrl = user?.profileImageUrl as string | undefined;

  /**
   * Initials for the avatar fallback.
   *
   * Matches `initials()` in components/Layout.tsx rather than importing it,
   * because App.tsx is the module that decides whether Layout ever renders and
   * pulling a component module in here for one helper inverts that.
   */
  const initials = [user?.firstName, user?.lastName]
    .filter(Boolean)
    .map((n: string) => n[0]?.toUpperCase())
    .join("") || "PP";

  /*
   * Masked email, so the customer can confirm WHICH account they are unlocking
   * without the address being readable over their shoulder. Same format as the
   * one on the signup screen.
   */
  const maskedEmail = typeof user?.email === "string"
    ? user.email.replace(/(.{2}).+(@.+)/, "$1***$2")
    : null;

  return (
    <div className="fixed inset-0 z-[9999] bg-background flex flex-col items-center justify-center px-6">
      <div className="w-full max-w-sm flex flex-col items-center">
        {/*
          Avatar instead of a generic shield.
          The shield said "this is a security screen", which the customer already
          knows; their own photo says "this is YOUR account", which is the thing
          worth confirming before typing a password into a full-screen overlay.
        */}
        <div className="w-[72px] h-[72px] rounded-full overflow-hidden bg-primary-surface flex items-center justify-center mb-4 ring-1 ring-border/60">
          {avatarUrl ? (
            <img src={avatarUrl} alt="" className="w-full h-full object-cover" />
          ) : (
            <span className="text-xl font-bold text-primary">{initials}</span>
          )}
        </div>

        <p className="text-sm text-muted-foreground">Welcome Back</p>
        <h1 className="text-2xl font-bold text-foreground mb-4">{firstName}</h1>

        {/*
          Which account this is, with a way to change it.
          The pencil signs out rather than editing anything — on a re-auth screen
          "use a different account" IS signing out, and pretending the field is
          editable would be a lie about what the button does.
        */}
        {maskedEmail && (
          <button
            onClick={() => logout()}
            className="inline-flex items-center gap-2 pl-3.5 pr-2.5 py-1.5 mb-6 rounded-full bg-muted/60 hover:bg-muted transition-colors group"
            data-testid="lock-switch-account"
            title="Sign out and use a different account"
          >
            <span className="text-xs font-medium text-foreground">{maskedEmail}</span>
            <span className="w-px h-3.5 bg-border" />
            <Pencil className="w-3.5 h-3.5 text-muted-foreground group-hover:text-foreground transition-colors" />
          </button>
        )}

        {/* Password form */}
        <form onSubmit={handlePasswordSubmit} className="w-full">
          <label htmlFor="lock-password" className="block text-xs font-semibold text-foreground mb-1.5">
            Password
          </label>
          <div className="relative mb-2">
            <input
              id="lock-password"
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={e => { setPassword(e.target.value); setError(""); }}
              placeholder="Enter your password"
              autoComplete="current-password"
              autoFocus
              className="w-full px-4 py-3.5 pr-12 rounded-xl border border-border bg-card text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary transition-all text-sm"
              disabled={loading}
              data-testid="lock-password-input"
            />
            <button
              type="button"
              onClick={() => setShowPassword(v => !v)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors p-1"
              tabIndex={-1}
              aria-label={showPassword ? "Hide password" : "Show password"}
            >
              {showPassword ? <EyeOff className="w-4.5 h-4.5" /> : <Eye className="w-4.5 h-4.5" />}
            </button>
          </div>

          {/*
            A locked-out customer needs this, and it was not here before: after
            enough wrong attempts the server blocks re-auth entirely, and the only
            affordance on screen was "Sign out" — which loses the session without
            explaining that resetting the password is the way back in.

            A full page load, not a wouter navigate: this overlay renders inside
            ProtectedRoute, so changing the location alone leaves it on screen.
          */}
          <div className="flex justify-end mb-4">
            <a
              href="/forgot-password"
              className="text-xs font-semibold text-primary hover:underline"
              data-testid="lock-reset-password"
            >
              Reset password
            </a>
          </div>

          {/* Error */}
          {error && (
            <p className="text-xs text-destructive font-medium mb-4 px-2 text-center">{error}</p>
          )}

          <button
            type="submit"
            disabled={loading || !password.trim()}
            className="w-full py-3.5 rounded-xl bg-primary-fill text-primary-foreground font-semibold text-sm hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            data-testid="lock-unlock-btn"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Verifying...
              </>
            ) : (
              "Unlock"
            )}
          </button>
        </form>

        {/*
          Deliberately NOT offering biometric unlock here — see the comment at the
          top of this component. The previous implementation was a WebAuthn
          assertion that verified nothing, and a fingerprint prompt that always
          succeeds is worse than no fingerprint prompt.
        */}

        {/* Sign out link */}
        <button
          onClick={() => logout()}
          className="mt-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <LogOut className="w-4 h-4" />
          Sign out
        </button>

        <p className="text-xs text-muted-foreground mt-6 opacity-60">
          PulsePay · Secured
        </p>
      </div>
    </div>
  );
}

// ── End App Lock ──────────────────────────────────────────────────────────────

function AdminProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  // Use /api/admin/session — checks DB column (adminOtpVerifiedAt) + session + in-memory map.
  // This is the ONLY reliable check because it works even when:
  // - The session cookie drops (cross-origin or Railway restart)
  // - useAuth() hasn't loaded yet
  // - The in-memory store was cleared by a container restart
  const [adminState, setAdminState] = useState<"checking" | "ok" | "denied">("checking");

  // Hook 1 — session check on mount (always runs, unconditional)
  useEffect(() => {
    let cancelled = false;
    /*
     * Identity from the session cookie or the signed bearer token.
     *
     * This sent `?userId=` so the backend could look the caller up in an in-memory
     * map. That route had no authentication at all, which made it an oracle for
     * "is this id an admin" against any id — so the parameter is gone.
     */
    /*
     * The admin session probe.
     *
     * The URL was hardcoded to https://pulsepay.com.ng, so a staging or preview
     * deployment asked PRODUCTION whether the visitor was an admin — and answered its
     * own guard from another environment's session. It now uses the same API base as
     * every other request in the app.
     */
    const adminToken = sessionStorage.getItem("adminToken") || "";
    fetch(`${API_BASE}/api/admin/session`, {
      credentials: "include",
      headers: adminToken ? { "X-Admin-Token": adminToken } : {},
    })
      .then(r => r.json())
      .then(data => { if (!cancelled) setAdminState(data.ok ? "ok" : "denied"); })
      .catch(() => { if (!cancelled) setAdminState("denied"); });
    return () => { cancelled = true; };
  }, []);

  // Hook 2 — redirect on denial (MUST be before any conditional return to satisfy Rules of Hooks)
  useEffect(() => {
    if (adminState === "denied") {
      // Clear the admin token too — leaving a valid bearer token in storage after
      // access was denied would keep it usable until it expired on its own.
      try {
        sessionStorage.removeItem("adminUserId");
        sessionStorage.removeItem("adminToken");
        sessionStorage.removeItem("adminChallenge");
        // Clear the pre-hardening localStorage copies for anyone upgrading.
        localStorage.removeItem("adminUserId");
        localStorage.removeItem("adminToken");
      } catch (_) {}
      window.location.replace("/admin-login");
    }
  }, [adminState]);

  // Conditional UI — only after all hooks are declared
  if (adminState === "checking" || adminState === "denied") {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#0a0a12]">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );
  }

  return <Component />;
}

function ProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const { isAuthenticated, isLoading, user, logout } = useAuth();
  const [, navigate] = useLocation();
  const { isLocked, unlock } = useAppLock();

  // useInactivityLogout() was called here with onWarning/onLogout handlers that
  // showed a "You'll be signed out in 1 minute" toast. The hook body was empty —
  // an intentional no-op — so neither callback could ever fire and the warning
  // was unreachable code that read as a working idle-logout feature. Removed
  // along with the hook; backgrounding is handled by useAppLock above.

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      // replace() removes the protected URL from history so back-button cannot return to it
      navigate("/login");
    }
  }, [isLoading, isAuthenticated, navigate]);

  if (isAuthenticated && isLocked) {
    return <AppLockScreen onUnlocked={unlock} user={user} />;
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );
  }

  if (user?.isSuspended) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen gap-4 p-6 text-center">
        <div className="w-16 h-16 rounded-full bg-destructive-surface flex items-center justify-center text-destructive text-3xl">!</div>
        <h1 className="text-2xl font-bold">Account Suspended</h1>
        <p className="text-muted-foreground max-w-sm">Your account has been suspended. Please contact support for assistance.</p>
        <div className="flex gap-3 mt-4">
          <button
            onClick={() => { navigate("/support"); }}
            className="px-6 py-2.5 rounded-xl bg-primary-fill text-primary-foreground text-sm font-semibold hover:opacity-90 transition-opacity"
            data-testid="button-contact-support-suspended"
          >
            Contact Support
          </button>
          <button
            /* Previously navigated to /login without ending the session, so the
               customer stayed signed in on the server and bounced straight back
               into the suspended screen. */
            onClick={() => { logout(); }}
            className="px-6 py-2.5 rounded-xl border border-border bg-card text-foreground text-sm font-semibold hover:bg-muted transition-colors"
            data-testid="button-signout-suspended"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen">
        <p className="text-muted-foreground mb-4">Redirecting to login...</p>
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );
  }

  /*
   * ONBOARDING GATE.
   *
   * A customer who has verified their contacts but not yet given a date of birth,
   * gender and address cannot use the product: 9PSB needs all three to open a
   * wallet, so every money feature would fail at the provider. Send them to finish.
   *
   * Keyed on `onboardingStep !== "COMPLETE"` rather than on the individual fields,
   * because that is the column the server enforces against and the two must not be
   * able to disagree. Every user who existed before the column was added is
   * backfilled to COMPLETE, so this cannot strand them.
   *
   * `undefined` is treated as complete, not incomplete: the field is absent while
   * /api/auth/user is in flight and on any deployment where the migration has not
   * run, and failing closed there would lock out the entire customer base rather
   * than one new signup.
   */
  const onboardingStep = (user as any)?.onboardingStep;
  const needsOnboarding = typeof onboardingStep === "string" && onboardingStep !== "COMPLETE";
  if (needsOnboarding) {
    return <Redirect to="/onboarding" />;
  }

  return <Component />;
}

/**
 * Is this build being served as the dedicated admin portal?
 *
 * ## What this used to be, and why it was wrong
 *
 * ```
 * const _isAdminHost =
 *   _hostname.endsWith(".vercel.app") ||
 *   _hostname === "admin.pulsepay.com.ng" ||
 *   import.meta.env.VITE_API_BASE_URL === "https://pulsepay.com.ng";
 * ```
 *
 * and `/` rendered a component that did `window.location.replace("/admin-login")`.
 *
 * Three problems:
 *
 *   1. **It never consulted auth state.** An anonymous visitor — a customer, a
 *      search crawler, anyone — landing on `/` was sent to the ADMIN LOGIN form.
 *      A customer app must send an unauthenticated visitor to the customer login,
 *      and must never advertise the admin console to someone who has no business
 *      knowing it exists.
 *
 *   2. **`.endsWith(".vercel.app")` matched any Vercel deployment**, including
 *      preview builds and anyone else's, so the behaviour depended on where the
 *      bundle happened to be hosted rather than on a decision we made.
 *
 *   3. **The third clause is a build-time variable about the API base**, which has
 *      nothing to do with whether this deployment is the admin portal. A consumer
 *      build that set `VITE_API_BASE_URL` turned its own landing page into an
 *      admin-login redirect.
 *
 * It is now a single explicit opt-in: `VITE_ADMIN_PORTAL=true`, set on the admin
 * deployment and nowhere else. A hostname is not a configuration decision.
 */
const IS_ADMIN_PORTAL_BUILD = import.meta.env.VITE_ADMIN_PORTAL === "true";

/**
 * Public marketing/auth routes have no dark-mode styling of their own — they
 * use the same design tokens (bg-background, text-foreground, ...) as the
 * authenticated app, and those tokens are redefined wholesale under a global
 * `.dark` selector in index.css. So a customer who switched the in-app theme
 * to dark, then logged out or clicked through to the landing page, saw dark
 * tokens applied to a layout that was only ever designed for light.
 *
 * `theme-init.js` covers the initial page load, but wouter navigates
 * client-side without a reload, so leaving the authenticated app for one of
 * these routes needs its own enforcement. Kept in sync with the identical list
 * in public/theme-init.js.
 */
const LIGHT_ONLY_PATHS = new Set([
  "/",
  "/login",
  "/signup",
  "/forgot-password",
  "/reset-password",
  "/privacy",
  "/terms",
  "/features",
  "/how-it-works",
  "/security",
  "/faq",
  "/contact",
  "/demo",
]);

/** Admin manages its own theme independently and is exempt from this rule. */
function isAdminRoute(path: string): boolean {
  return path === "/admin" || path === "/admin-login" || path.startsWith("/admin/");
}

function useEnforceLightOnPublicRoutes(path: string) {
  // "/" is dual-purpose: Home.tsx renders the light-only marketing page for a
  // signed-out visitor, but switches to <Dashboard/> (which legitimately
  // supports dark mode, via Layout.tsx) once authenticated. Every other entry
  // in LIGHT_ONLY_PATHS is genuinely light-only regardless of auth state —
  // Login.tsx and Signup.tsx have no such render-swap, so a still-authenticated
  // user landing on /login directly sees the plain login form, not a redirect.
  const { isAuthenticated } = useAuth();

  useEffect(() => {
    if (isAdminRoute(path)) return;
    if (!LIGHT_ONLY_PATHS.has(path)) return;
    if (path === "/" && isAuthenticated) return;
    const root = document.documentElement;
    if (root.classList.contains("dark")) {
      root.classList.remove("dark");
      root.classList.add("light");
    }
  }, [path, isAuthenticated]);
}

/**
 * Shown while a route's chunk is in flight.
 *
 * Deliberately quiet: chunks are small enough that this is usually a single
 * frame, so a large branded splash would read as a flash of unwanted content.
 * It reserves the viewport height to stop the layout jumping when the real
 * screen mounts.
 */
function RouteFallback() {
  return (
    <div
      className="flex min-h-[60vh] items-center justify-center"
      role="status"
      aria-live="polite"
    >
      <span className="sr-only">Loading</span>
      <span
        className="h-6 w-6 animate-spin rounded-full border-2 border-border border-t-primary"
        aria-hidden="true"
      />
    </div>
  );
}

function Router() {
  const [location] = useLocation();
  useEnforceLightOnPublicRoutes(location);
  return (
    <div key={location} className="animate-in fade-in slide-in-from-bottom-1 duration-300 ease-out">
    <Suspense fallback={<RouteFallback />}>
    <Switch>
      {/*
        * On the admin portal build, `/` shows the admin sign-in page directly.
        *
        * It used to `window.location.replace("/admin-login")` regardless of who was
        * asking — so an anonymous customer landing on the root of that deployment was
        * redirected to the admin login form. Rendering the component instead of
        * redirecting means there is no redirect for an attacker to observe, and on
        * every OTHER build `/` is the customer landing page, unchanged.
        */}
      <Route path="/" component={IS_ADMIN_PORTAL_BUILD ? AdminLogin : Home} />
      <Route path="/login" component={Login} />
      <Route path="/signup" component={Signup} />
      <Route path="/forgot-password" component={ForgotPassword} />
      <Route path="/reset-password" component={ResetPassword} />
      <Route path="/privacy" component={Privacy} />
      <Route path="/terms" component={Terms} />
      <Route path="/features" component={Features} />
      <Route path="/how-it-works" component={HowItWorks} />
      <Route path="/security" component={SecurityPage} />
      <Route path="/faq" component={FAQ} />
      <Route path="/contact" component={Contact} />
      <Route path="/demo" component={Demo} />
      {/*
        Deliberately NOT wrapped in ProtectedRoute: that guard redirects an
        incomplete customer here, so wrapping this route in it would redirect to
        itself. Onboarding does its own auth check via /api/onboarding/status,
        which 401s for an anonymous caller.
      */}
      <Route path="/onboarding" component={Onboarding} />
      <Route path="/dashboard"><ProtectedRoute component={Dashboard} /></Route>
      <Route path="/airtime"><ProtectedRoute component={Airtime} /></Route>
      <Route path="/data"><ProtectedRoute component={DataTopup} /></Route>
      <Route path="/electricity"><ProtectedRoute component={Electricity} /></Route>
      <Route path="/cable"><ProtectedRoute component={CableTV} /></Route>
      <Route path="/transactions/:id"><ProtectedRoute component={TransactionDetails} /></Route>
      <Route path="/transactions"><ProtectedRoute component={Transactions} /></Route>
      <Route path="/subscriptions"><ProtectedRoute component={Subscriptions} /></Route>
      {/*
        Support is authenticated: it is a case management surface tied to an
        account. It used to be a public route serving a second, different contact
        form to visitors — /contact is now the single public path, and Support
        redirects there for anyone not signed in.
      */}
      <Route path="/support/report"><ProtectedRoute component={ReportTransactionIssue} /></Route>
      <Route path="/support/tickets/:reference"><ProtectedRoute component={TicketDetail} /></Route>
      <Route path="/support"><ProtectedRoute component={Support} /></Route>
      <Route path="/add-funds"><ProtectedRoute component={FundWallet} /></Route>
      <Route path="/transfer"><ProtectedRoute component={Transfer} /></Route>
      <Route path="/cards"><ProtectedRoute component={VirtualCards} /></Route>
      <Route path="/vault"><ProtectedRoute component={Vault} /></Route>
      <Route path="/kyc"><ProtectedRoute component={KYC} /></Route>
      <Route path="/admin-login" component={AdminLogin} />
      <Route path="/admin/accept-invite" component={AcceptAdminInvite} />
      <Route path="/admin"><AdminProtectedRoute component={Admin} /></Route>
      <Route path="/profile"><ProtectedRoute component={Profile} /></Route>
      <Route path="/settings"><ProtectedRoute component={Settings} /></Route>
      {/* Phase 3 information architecture: five primary destinations. */}
      <Route path="/money"><ProtectedRoute component={MoneyPage} /></Route>
      {/* Fin — renamed from "Money AI". /money-ai kept as a redirect so existing
          links, bookmarks and push deep links do not 404. */}
      <Route path="/fin"><ProtectedRoute component={Fin} /></Route>
      <Route path="/money-ai"><Redirect to="/fin" /></Route>
      <Route path="/payments"><ProtectedRoute component={Payments} /></Route>
      <Route path="/services"><ProtectedRoute component={Services} /></Route>
      <Route path="/rewards"><ProtectedRoute component={Rewards} /></Route>
      <Route path="/account"><ProtectedRoute component={Account} /></Route>
      {/* "More" is retired. Keep the path working for old links, bookmarks and
          push notifications rather than 404ing them. */}
      <Route path="/more"><Redirect to="/services" /></Route>
      <Route path="/security-center"><ProtectedRoute component={SecurityCenter} /></Route>
      <Route path="/notifications"><ProtectedRoute component={NotificationsPage} /></Route>
      {/*
        * Anything else under /admin is Not Found, explicitly.
        *
        * There was no /admin/* catch-all, so an unknown admin path fell through to the
        * consumer NotFound page — which renders the customer app's chrome and
        * navigation. A stranger poking at /admin/users got a branded customer page,
        * which both looks like a bug and confirms the app is one surface.
        */}
      <Route path="/admin/:rest*" component={NotFound} />
      <Route component={NotFound} />
    </Switch>
    </Suspense>
    </div>
  );
}

function GlobalProviders({ children }: { children: ReactNode }) {
  const [lockedState, setLockedState] = useState<{ open: boolean; lockedUntil?: string; isManuallyLocked?: boolean }>({ open: false });

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      setLockedState({ open: true, lockedUntil: detail.lockedUntil, isManuallyLocked: detail.isManuallyLocked });
    };
    window.addEventListener("accountLocked", handler);
    return () => window.removeEventListener("accountLocked", handler);
  }, []);

  return (
    <>
      {children}
      <AccountLockedModal
        open={lockedState.open}
        onClose={() => setLockedState({ open: false })}
        lockedUntil={lockedState.lockedUntil}
        isManuallyLocked={lockedState.isManuallyLocked}
      />
    </>
  );
}

function PushSubscriber() {
  const { isAuthenticated } = useAuth();
  useEffect(() => {
    if (!isAuthenticated || !("serviceWorker" in navigator) || !("PushManager" in window)) return;
    let cancelled = false;
    (async () => {
      try {
        const reg = await navigator.serviceWorker.register("/sw.js");
        const vapidRes = await fetch(`${API_BASE}/api/push/vapid-key`);
        const { publicKey } = await vapidRes.json();
        if (!publicKey || cancelled) return;
        const existing = await reg.pushManager.getSubscription();
        if (existing) return;
        const permission = await Notification.requestPermission();
        if (permission !== "granted" || cancelled) return;
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: publicKey,
        });
        await fetch(`${API_BASE}/api/push/subscribe`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(sub.toJSON()),
        });
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [isAuthenticated]);
  return null;
}

function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light" storageKey="pulsepay-ui-theme">
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <Toaster />
            <GlobalProviders>
              <PushSubscriber />
              <Router />
            </GlobalProviders>
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;

