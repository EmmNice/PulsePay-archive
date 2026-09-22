import { Switch, Route, Redirect, useLocation } from "wouter";
import { queryClient, API_BASE } from "./lib/queryClient";
/*
 * Routes are split with `lazyRoute`, not `React.lazy`, so that a customer holding a stale
 * document after a deploy recovers by reloading instead of being shown a crash screen.
 * See lib/lazyRoute.ts — this is the single most common cause of the fallback screen in
 * an app that deploys often, and it is not a bug in the screen that appears to fail.
 */
import { lazyRoute } from "./lib/lazyRoute";
import {
  BUILD_ID,
  isChunkLoadError,
  newErrorRef,
  reportClientError,
} from "./lib/clientErrorReport";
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

// Every other route is a separate chunk, fetched on first navigation, so a
// customer only downloads the screens they actually open.
//
// The admin console is not in this file, and not in this bundle. It is a separate
// entry point (src/AdminApp.tsx) built and deployed on its own. Lazy-loading it from
// here used to keep it out of the first chunk but not out of the deployment — around
// five thousand lines of back-office code was still shipped to the customer origin
// and fetchable by anyone who guessed the chunk name.
const Dashboard = lazyRoute("Dashboard", () => import("@/pages/Dashboard"));
const Transactions = lazyRoute("Transactions", () => import("@/pages/Transactions"));
const Subscriptions = lazyRoute("Subscriptions", () => import("@/pages/Subscriptions"));
const Airtime = lazyRoute("Airtime", () => import("@/pages/Airtime"));
const DataTopup = lazyRoute("DataTopup", () => import("@/pages/DataTopup"));
const Electricity = lazyRoute("Electricity", () => import("@/pages/Electricity"));
const CableTV = lazyRoute("CableTV", () => import("@/pages/CableTV"));
const Support = lazyRoute("Support", () => import("@/pages/Support"));
const TicketDetail = lazyRoute("TicketDetail", () => import("@/pages/TicketDetail"));
const ReportTransactionIssue = lazyRoute("ReportTransactionIssue", () => import("@/pages/ReportTransactionIssue"));
/*
 * REMOVED: `const AddFunds = lazyRoute("AddFunds", () => import("@/pages/AddFunds"));`
 *
 * `/add-funds` routes to `FundWallet`, so `AddFunds` was never rendered — but the lazy
 * import still pulled it into the build as its own chunk. Dropping the import stops an
 * unreachable duplicate of the funding screen shipping to customers, and stops it being
 * routed by accident. The file itself is left in place pending a decision on whether to
 * delete it; a test reads it as source.
 */
const Profile = lazyRoute("Profile", () => import("@/pages/Profile"));
const NameChange = lazyRoute("NameChange", () => import("@/pages/NameChange"));
const ForgotPassword = lazyRoute("ForgotPassword", () => import("@/pages/ForgotPassword"));
const ResetPassword = lazyRoute("ResetPassword", () => import("@/pages/ResetPassword"));
const Privacy = lazyRoute("Privacy", () => import("@/pages/Privacy"));
const Terms = lazyRoute("Terms", () => import("@/pages/Terms"));
const Transfer = lazyRoute("Transfer", () => import("@/pages/Transfer"));
const VirtualCards = lazyRoute("VirtualCards", () => import("@/pages/VirtualCards"));
const Vault = lazyRoute("Vault", () => import("@/pages/Vault"));
const GiftCards = lazyRoute("GiftCards", () => import("@/pages/GiftCards"));
const GiftCardBuy = lazyRoute("GiftCardBuy", () => import("@/pages/GiftCardBuy"));
const GiftCardDetail = lazyRoute("GiftCardDetail", () => import("@/pages/GiftCardDetail"));
const FundWallet = lazyRoute("FundWallet", () => import("@/pages/FundWallet"));
const KYC = lazyRoute("KYC", () => import("@/pages/KYC"));
const Onboarding = lazyRoute("Onboarding", () => import("@/pages/Onboarding"));
const Settings = lazyRoute("Settings", () => import("@/pages/Settings"));
const Fin = lazyRoute("Fin", () => import("@/pages/MoneyAI"));
const TransactionDetails = lazyRoute("TransactionDetails", () => import("@/pages/TransactionDetails"));
const MoneyPage = lazyRoute("MoneyPage", () => import("@/pages/Money"));
const Payments = lazyRoute("Payments", () => import("@/pages/Payments"));
const Services = lazyRoute("Services", () => import("@/pages/Services"));
const Rewards = lazyRoute("Rewards", () => import("@/pages/Rewards"));
const Account = lazyRoute("Account", () => import("@/pages/Account"));
const SecurityCenter = lazyRoute("SecurityCenter", () => import("@/pages/SecurityCenter"));
const NotificationsPage = lazyRoute("NotificationsPage", () => import("@/pages/Notifications"));
const Demo = lazyRoute("Demo", () => import("@/pages/Demo"));
const Features = lazyRoute("Features", () => import("@/pages/Features"));
const HowItWorks = lazyRoute("HowItWorks", () => import("@/pages/HowItWorks"));
const SecurityPage = lazyRoute("SecurityPage", () => import("@/pages/Security"));
const FAQ = lazyRoute("FAQ", () => import("@/pages/FAQ"));
const Contact = lazyRoute("Contact", () => import("@/pages/Contact"));

import { useAuth } from "@/hooks/use-auth";
import { useEffect, useState, useRef, useCallback, Component, Suspense } from "react";
import type { ReactNode } from "react";
import { ThemeProvider } from "@/hooks/use-theme";
import { AccountLockedModal } from "@/components/AccountLockedModal";
import { CUSTOMER_THEME_KEY } from "@/lib/storageKeys";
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

/**
 * Shown when the crash was a route chunk that would not load.
 *
 * ## Why this is a separate screen and not the generic one
 *
 * Because the generic one would be false. Nothing went wrong with this customer's account
 * or with the screen they clicked — their browser is running a build we have since
 * replaced, and it is asking for files that no longer exist under those names. The cure is
 * to fetch the current build, which is a reload, and the honest thing to say is that a new
 * version is available.
 *
 * Saying "something went wrong" instead has a real cost: it invites a support ticket for a
 * non-fault, and it teaches customers that PulsePay breaks at random. A customer who reads
 * "a new version is ready" and clicks reload has had a mildly clunky moment, not an outage.
 *
 * `lazyRoute` already attempts this reload automatically. Reaching this screen means the
 * automatic attempt was spent or could not be made safely — so the reload here is manual
 * and deliberate, which is also what prevents a refresh loop.
 */
function StaleBuildScreen() {
  return (
    <div
      className="select-none flex flex-col items-center justify-center min-h-screen bg-muted dark:bg-background p-6"
      aria-live="assertive"
    >
      <div className="w-full max-w-sm mx-auto flex flex-col items-center gap-5 text-center">
        <div className="relative flex items-center justify-center w-20 h-20">
          <div className="absolute inset-0 rounded-full bg-primary/10" />
          <svg
            className="relative w-9 h-9 text-primary"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 2v6h-6" />
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
            <path d="M3 22v-6h6" />
            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
          </svg>
        </div>

        <div className="space-y-2">
          <h1 className="text-xl font-bold text-foreground tracking-tight">
            A new version of PulsePay is ready
          </h1>
          <p className="text-sm text-muted-foreground leading-relaxed max-w-xs mx-auto">
            {/*
              Says explicitly that nothing is wrong with their money. That is the actual
              worry when a banking app shows an error screen, and this screen can answer it
              truthfully — a chunk that failed to download never reached any account state.
            */}
            Reload to continue. Your account and balance are unaffected.
          </p>
        </div>

        <button
          onClick={() => window.location.reload()}
          data-testid="button-reload-stale-build"
          className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-foreground text-background text-sm font-semibold hover:opacity-85 active:scale-[0.97] transition-all shadow-sm"
        >
          Reload PulsePay
        </button>

        <p className="text-caption text-muted-foreground/70">Build {BUILD_ID}</p>
      </div>
    </div>
  );
}

/**
 * The last line of defence for a render that threw.
 *
 * ## What changed here, and why
 *
 * This used to do one thing on catch: `console.error`. The customer's console is not a
 * place we can read, so in practice every crash was reported to nobody — the only signal
 * that reached us was somebody describing a grey screen. That is why the fallback screen
 * could persist across several deploys with no one able to say what caused it.
 *
 * Three things are different now:
 *
 *   1. **The crash is reported to the server**, scrubbed, with the route and the build id.
 *      See lib/clientErrorReport.ts.
 *   2. **The customer gets a reference code on screen.** It is generated locally, so it is
 *      readable even when the network is the broken thing, and it lets support find the
 *      matching record instead of asking "what did it say?".
 *   3. **A stale build is treated as its own case.** After a deploy, an out-of-date
 *      document asks for chunk filenames that no longer exist; that is not a fault in the
 *      screen the customer clicked, and telling them "something went wrong" is simply
 *      untrue. They are told a new version is available and offered a reload, which fixes
 *      it. (lib/lazyRoute.ts tries to do this automatically first; this screen is what
 *      happens when the automatic attempt has already been spent.)
 */
type ErrorBoundaryState = {
  error: Error | null;
  /** Local, readable, on screen at the instant of the crash. */
  ref: string | null;
  /** Whether this was a failed route chunk rather than a genuine code fault. */
  stale: boolean;
};

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null, ref: null, stale: false };
  }
  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    /*
     * The reference is minted here rather than in `componentDidCatch` so that it is part
     * of the same state update that renders the fallback. Generated in the render path is
     * safe because `newErrorRef` cannot throw — it falls back to `Math.random` if `crypto`
     * is missing — and it guarantees the code on screen is the code we report.
     */
    return { error, ref: newErrorRef(), stale: isChunkLoadError(error) };
  }
  componentDidCatch(error: Error, info: { componentStack: string }) {
    // Kept: on a developer's machine this is still the fastest way to see what happened.
    console.error("[PulsePay ErrorBoundary] Caught render exception:", error, info.componentStack);
    reportClientError({
      kind: isChunkLoadError(error) ? "chunk_load" : "render",
      error,
      componentStack: info.componentStack,
      ref: this.state.ref,
    });
  }
  render() {
    if (this.state.error) {
      if (this.state.stale) return <StaleBuildScreen />;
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

            {/*
              The reference, shown because "it said something went wrong" is not a
              reportable fault. With this on screen, a support conversation starts from the
              actual error, its route and its build instead of from a guess.
            */}
            <div className="w-full rounded-2xl border border-border bg-card/60 px-4 py-3">
              <p className="text-caption text-muted-foreground">
                Quote this reference to support
              </p>
              <p
                className="text-sm font-bold tracking-wider text-foreground mt-0.5 select-all"
                data-testid="text-error-ref"
              >
                {this.state.ref ?? "unavailable"}
              </p>
            </div>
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

function ProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const { isAuthenticated, isLoading, user, logout, sessionCheckFailed, retrySessionCheck } =
    useAuth();
  const [, navigate] = useLocation();
  const { isLocked, unlock } = useAppLock();

  // useInactivityLogout() was called here with onWarning/onLogout handlers that
  // showed a "You'll be signed out in 1 minute" toast. The hook body was empty —
  // an intentional no-op — so neither callback could ever fire and the warning
  // was unreachable code that read as a working idle-logout feature. Removed
  // along with the hook; backgrounding is handled by useAppLock above.

  useEffect(() => {
    /*
     * `sessionCheckFailed` is not a signed-out state, so it must not redirect.
     *
     * Without that condition, a 502 during a deploy or a dropped connection on a cold start
     * sent a signed-in customer to the login form — telling them their session had ended
     * when we had simply failed to ask. See `fetchUser` in hooks/use-auth.ts.
     */
    if (!isLoading && !isAuthenticated && !sessionCheckFailed) {
      // replace() removes the protected URL from history so back-button cannot return to it
      navigate("/login");
    }
  }, [isLoading, isAuthenticated, sessionCheckFailed, navigate]);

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

  {
    /*
     * We could not find out whether they are signed in — so say that, and offer to try
     * again. This branch sits BEFORE the `!isAuthenticated` one because both are true here
     * and only this one is honest: it does not claim the session ended, and it does not
     * claim they are still signed in either.
     *
     * No vendor names and no status codes: the customer can act on "try again", not on 502.
     */
  }
  if (sessionCheckFailed) {
    return (
      <div
        className="flex flex-col items-center justify-center min-h-screen gap-4 p-6 text-center"
        data-testid="session-check-failed"
      >
        <div className="w-14 h-14 rounded-full bg-warning-surface flex items-center justify-center text-warning text-2xl">
          !
        </div>
        <h1 className="text-xl font-bold">Can't reach PulsePay</h1>
        <p className="text-muted-foreground max-w-sm text-sm">
          We couldn't check your session. You have not been signed out — please check your
          connection and try again.
        </p>
        <div className="flex gap-3 mt-2">
          <button
            onClick={() => { retrySessionCheck(); }}
            className="px-6 py-2.5 rounded-xl bg-primary-fill text-primary-foreground text-sm font-semibold hover:opacity-90 transition-opacity"
            data-testid="button-retry-session-check"
          >
            Try again
          </button>
          <button
            onClick={() => { navigate("/login"); }}
            className="px-6 py-2.5 rounded-xl border border-border bg-card text-foreground text-sm font-semibold hover:bg-muted transition-colors"
            data-testid="button-session-check-login"
          >
            Sign in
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

function useEnforceLightOnPublicRoutes(path: string) {
  // "/" is dual-purpose: Home.tsx renders the light-only marketing page for a
  // signed-out visitor, but switches to <Dashboard/> (which legitimately
  // supports dark mode, via Layout.tsx) once authenticated. Every other entry
  // in LIGHT_ONLY_PATHS is genuinely light-only regardless of auth state —
  // Login.tsx and Signup.tsx have no such render-swap, so a still-authenticated
  // user landing on /login directly sees the plain login form, not a redirect.
  const { isAuthenticated } = useAuth();

  useEffect(() => {
    // No admin exemption is needed any more: the admin console is a separate
    // application with its own theme storage key, and none of its routes exist in
    // this bundle.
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
        `/` is the customer landing page, unconditionally.

        This used to be a ternary on a build-time flag, so one variable decided which
        product the whole deployment was. Set on the wrong deployment, it published
        the internal back-office sign-in on the public customer domain — which is
        exactly what happened. The console is now a separate entry point, so there is
        no flag here to get wrong and no back-office component in this bundle to
        render even if there were.
      */}
      <Route path="/" component={Home} />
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
      {/*
        * PulseGifts. Order matters in a wouter Switch: the two specific paths must precede the hub, or
        * `/gift-cards/buy/SGF_4` would be matched by `/gift-cards` and the customer would land back on
        * the list instead of the amount picker.
        */}
      <Route path="/gift-cards/buy/:code"><ProtectedRoute component={GiftCardBuy} /></Route>
      <Route path="/gift-cards/:id"><ProtectedRoute component={GiftCardDetail} /></Route>
      <Route path="/gift-cards"><ProtectedRoute component={GiftCards} /></Route>
      <Route path="/kyc"><ProtectedRoute component={KYC} /></Route>
      <Route path="/profile"><ProtectedRoute component={Profile} /></Route>
      <Route path="/name-change"><ProtectedRoute component={NameChange} /></Route>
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
        No `/admin/*` case, deliberately.
        
        There used to be an explicit `/admin/:rest*` route here so that an unknown
        admin path did not render the customer app's chrome. That distinction is now
        the opposite of what we want: `/admin` and `/admin-login` must be
        indistinguishable from any other unknown path on this origin, or the
        difference itself tells a scanner that an admin surface exists somewhere.
        
        Falling through to the same `NotFound` as `/xyzzy` is the point.
      */}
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

/*
 * `PushSubscriber` was here: it registered /sw.js, fetched a VAPID key and subscribed
 * the browser to Web Push.
 *
 * Removed with the Web Push transport it depended on. That implementation was a test
 * scaffold and never worked in a way anyone could rely on — with no VAPID keys set the
 * server generated an ephemeral pair on every boot, so every subscription it stored was
 * invalidated by the next deploy.
 *
 * In-app notifications are unaffected: GET /api/notifications still backs the
 * notification list on every platform. What is gone is the browser banner.
 *
 * If browser push is wanted again, it should be a second transport behind
 * ../notifications/notifyUser on the server rather than a parallel path — that is the
 * whole point of routing every notification through one function.
 */

function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light" storageKey={CUSTOMER_THEME_KEY}>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <Toaster />
            <GlobalProviders>

              <Router />
            </GlobalProviders>
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;

