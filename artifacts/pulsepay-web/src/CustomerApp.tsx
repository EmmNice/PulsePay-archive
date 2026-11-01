import { Switch, Route, Redirect, useLocation } from "wouter";
import { standardAvatarUrl } from "@/lib/avatar";
import { queryClient, API_BASE } from "./lib/queryClient";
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

import NotFound from "@/pages/not-found";
import Home from "@/pages/Home";
import Login from "@/pages/Login";
import Signup from "@/pages/Signup";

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
const Profile = lazyRoute("Profile", () => import("@/pages/Profile"));
const NameChange = lazyRoute("NameChange", () => import("@/pages/NameChange"));
const ForgotPassword = lazyRoute("ForgotPassword", () => import("@/pages/ForgotPassword"));
const ResetPassword = lazyRoute("ResetPassword", () => import("@/pages/ResetPassword"));
const Privacy = lazyRoute("Privacy", () => import("@/pages/Privacy"));
const Terms = lazyRoute("Terms", () => import("@/pages/Terms"));
const Transfer = lazyRoute("Transfer", () => import("@/pages/Transfer"));
const VirtualCards = lazyRoute("VirtualCards", () => import("@/pages/VirtualCards"));
const Vault = lazyRoute("Vault", () => import("@/pages/Vault"));
const MoneyManager = lazyRoute("MoneyManager", () => import("@/pages/MoneyManager"));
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
const FaceCapture = lazyRoute("FaceCapture", () => import("@/pages/FaceCapture"));
const LivenessReturn = lazyRoute("LivenessReturn", () => import("@/pages/LivenessReturn"));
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
import { IdentityCheckDialog } from "@/components/IdentityCheckDialog";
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
          <h1 className="text-xl font-bold text-foreground">
            A new version of PulsePay is ready
          </h1>
          <p className="text-sm text-muted-foreground leading-relaxed max-w-xs mx-auto">
            {}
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

type ErrorBoundaryState = {
  error: Error | null;
  ref: string | null;
  stale: boolean;
};

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null, ref: null, stale: false };
  }
  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error, ref: newErrorRef(), stale: isChunkLoadError(error) };
  }
  componentDidCatch(error: Error, info: { componentStack: string }) {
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
            {}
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
              <h1 className="text-xl font-bold text-foreground">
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

            {}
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

    /*
     * `returningFromHide` says whether the tab was hidden in THIS page's lifetime.
     *
     * The shared rule fails closed when the hidden-at time is missing: if we know the customer left
     * but not for how long, we ask for the PIN. On a fresh page load or a lock-mode change nothing was
     * hidden, so a missing time means "never left", not "lost" — those checks only act on a time that
     * was actually recorded (a previous session's hide still counts, since it is kept in storage).
     */
    function evaluate(returningFromHide: boolean) {
      const backgroundedAt = readBackgroundedAt();
      if (backgroundedAt === null && !returningFromHide) return;
      if (shouldLockAfterBackground({ mode, backgroundedAt, now: Date.now() })) {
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
      clearTimer();
      bgTimer.current = setTimeout(lock, lockAfterMs(mode) ?? 0);
    }

    function onVisible() {
      clearTimer();
      evaluate(true);
    }

    function onVisibility() {
      if (document.visibilityState === "hidden") onHidden();
      else onVisible();
    }

    function onPageHide() {
      onHidden();
    }

    function onModeChanged() {
      mode = readLockMode();
      clearTimer();
      evaluate(false);
    }

    evaluate(false);

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener(LOCK_MODE_CHANGED_EVENT, onModeChanged);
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
  const avatarUrl = standardAvatarUrl(user?.profileImageUrl as string | undefined);

  const initials = [user?.firstName, user?.lastName]
    .filter(Boolean)
    .map((n: string) => n[0]?.toUpperCase())
    .join("") || "PP";

  const maskedEmail = typeof user?.email === "string"
    ? user.email.replace(/(.{2}).+(@.+)/, "$1***$2")
    : null;

  return (
    <div className="fixed inset-0 z-[9999] bg-background flex flex-col items-center justify-center px-6">
      <div className="w-full max-w-sm flex flex-col items-center">
        {}
        <div className="w-[72px] h-[72px] rounded-full overflow-hidden bg-primary-surface flex items-center justify-center mb-4 ring-1 ring-border/60">
          {avatarUrl ? (
            <img src={avatarUrl} alt="" className="w-full h-full object-cover" />
          ) : (
            <span className="text-xl font-bold text-primary">{initials}</span>
          )}
        </div>

        <p className="text-sm text-muted-foreground">Welcome Back</p>
        <h1 className="text-2xl font-bold text-foreground mb-4">{firstName}</h1>

        {}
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

        {}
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

          {}
          <div className="flex justify-end mb-4">
            <a
              href="/forgot-password"
              className="text-xs font-semibold text-primary hover:underline"
              data-testid="lock-reset-password"
            >
              Reset password
            </a>
          </div>

          {}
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

        {}

        {}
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

function ProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const { isAuthenticated, isLoading, user, logout, sessionCheckFailed, retrySessionCheck } =
    useAuth();
  const [, navigate] = useLocation();
  const { isLocked, unlock } = useAppLock();

  useEffect(() => {
    if (!isLoading && !isAuthenticated && !sessionCheckFailed) {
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

  const onboardingStep = (user as any)?.onboardingStep;
  const needsOnboarding = typeof onboardingStep === "string" && onboardingStep !== "COMPLETE";
  if (needsOnboarding) {
    return <Redirect to="/onboarding" />;
  }

  return <Component />;
}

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
  const { isAuthenticated } = useAuth();

  useEffect(() => {
    if (!LIGHT_ONLY_PATHS.has(path)) return;
    if (path === "/" && isAuthenticated) return;
    const root = document.documentElement;
    if (root.classList.contains("dark")) {
      root.classList.remove("dark");
      root.classList.add("light");
    }
  }, [path, isAuthenticated]);
}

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
      {}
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
      {}
      <Route path="/onboarding" component={Onboarding} />
      <Route path="/dashboard"><ProtectedRoute component={Dashboard} /></Route>
      <Route path="/airtime"><ProtectedRoute component={Airtime} /></Route>
      <Route path="/data"><ProtectedRoute component={DataTopup} /></Route>
      <Route path="/electricity"><ProtectedRoute component={Electricity} /></Route>
      <Route path="/cable"><ProtectedRoute component={CableTV} /></Route>
      <Route path="/transactions/:id"><ProtectedRoute component={TransactionDetails} /></Route>
      <Route path="/transactions"><ProtectedRoute component={Transactions} /></Route>
      <Route path="/subscriptions"><ProtectedRoute component={Subscriptions} /></Route>
      {}
      <Route path="/support/report"><ProtectedRoute component={ReportTransactionIssue} /></Route>
      <Route path="/support/tickets/:reference"><ProtectedRoute component={TicketDetail} /></Route>
      <Route path="/support"><ProtectedRoute component={Support} /></Route>
      <Route path="/add-funds"><ProtectedRoute component={FundWallet} /></Route>
      <Route path="/transfer"><ProtectedRoute component={Transfer} /></Route>
      <Route path="/cards"><ProtectedRoute component={VirtualCards} /></Route>
      <Route path="/vault"><ProtectedRoute component={Vault} /></Route>
      <Route path="/money-manager"><ProtectedRoute component={MoneyManager} /></Route>
      {}
      <Route path="/gift-cards/buy/:code"><ProtectedRoute component={GiftCardBuy} /></Route>
      <Route path="/gift-cards/:id"><ProtectedRoute component={GiftCardDetail} /></Route>
      <Route path="/gift-cards"><ProtectedRoute component={GiftCards} /></Route>
      <Route path="/kyc"><ProtectedRoute component={KYC} /></Route>
      <Route path="/profile"><ProtectedRoute component={Profile} /></Route>
      <Route path="/name-change"><ProtectedRoute component={NameChange} /></Route>
      <Route path="/settings"><ProtectedRoute component={Settings} /></Route>
      {}
      <Route path="/money"><ProtectedRoute component={MoneyPage} /></Route>
      {}
      <Route path="/fin"><ProtectedRoute component={Fin} /></Route>
      <Route path="/money-ai"><Redirect to="/fin" /></Route>
      <Route path="/payments"><ProtectedRoute component={Payments} /></Route>
      <Route path="/services"><ProtectedRoute component={Services} /></Route>
      <Route path="/rewards"><ProtectedRoute component={Rewards} /></Route>
      <Route path="/account"><ProtectedRoute component={Account} /></Route>
      {}
      <Route path="/more"><Redirect to="/services" /></Route>
      <Route path="/security-center"><ProtectedRoute component={SecurityCenter} /></Route>
      <Route path="/identity/face-capture" component={FaceCapture} />
      <Route path="/identity/liveness-return" component={LivenessReturn} />
      <Route path="/notifications"><ProtectedRoute component={NotificationsPage} /></Route>
      {}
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

function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light" storageKey={CUSTOMER_THEME_KEY}>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <Toaster />
            <IdentityCheckDialog />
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
