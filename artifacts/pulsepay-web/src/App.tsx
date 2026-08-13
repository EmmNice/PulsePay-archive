import { Switch, Route, useLocation } from "wouter";
import { queryClient, API_BASE, apiRequest } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import Home from "@/pages/Home";
import Login from "@/pages/Login";
import Signup from "@/pages/Signup";
import Dashboard from "@/pages/Dashboard";
import Transactions from "@/pages/Transactions";
import Subscriptions from "@/pages/Subscriptions";
import Airtime from "@/pages/Airtime";
import DataTopup from "@/pages/DataTopup";
import Electricity from "@/pages/Electricity";
import CableTV from "@/pages/CableTV";
import Support from "@/pages/Support";
import AddFunds from "@/pages/AddFunds";
import Admin from "@/pages/Admin";
import AdminLogin from "@/pages/AdminLogin";
import AcceptAdminInvite from "@/pages/AcceptAdminInvite";
import Profile from "@/pages/Profile";
import ForgotPassword from "@/pages/ForgotPassword";
import ResetPassword from "@/pages/ResetPassword";
import Privacy from "@/pages/Privacy";
import Terms from "@/pages/Terms";
import Transfer from "@/pages/Transfer";
import VirtualCards from "@/pages/VirtualCards";
import Vault from "@/pages/Vault";
import FundWallet from "@/pages/FundWallet";
import KYC from "@/pages/KYC";
import Settings from "@/pages/Settings";
// Information-architecture hubs introduced in the Phase 3 nav rework.
import MoneyPage from "@/pages/Money";
import Payments from "@/pages/Payments";
import More from "@/pages/More";
import SecurityCenter from "@/pages/SecurityCenter";
import NotificationsPage from "@/pages/Notifications";
import Demo from "@/pages/Demo";
import Features from "@/pages/Features";
import HowItWorks from "@/pages/HowItWorks";
import SecurityPage from "@/pages/Security";
import FAQ from "@/pages/FAQ";
import Contact from "@/pages/Contact";
import { useAuth } from "@/hooks/use-auth";
import { useEffect, useState, useRef, useCallback, Component } from "react";
import type { ReactNode } from "react";
import { ThemeProvider } from "@/hooks/use-theme";
import { AccountLockedModal } from "@/components/AccountLockedModal";
import { useInactivityLogout } from "@/hooks/use-inactivity-logout";
import { ShieldCheck, Loader2, Fingerprint } from "lucide-react";

import { useToast } from "@/hooks/use-toast";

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
          className="select-none flex flex-col items-center justify-center min-h-screen bg-slate-50 dark:bg-slate-950 p-6"
          aria-live="assertive"
        >
          <div className="w-full max-w-sm mx-auto flex flex-col items-center gap-5 text-center">
            {/* Neutral icon — shield with subtle exclamation */}
            <div className="relative flex items-center justify-center w-20 h-20">
              <div className="absolute inset-0 rounded-full bg-slate-200/70 dark:bg-slate-800/70 backdrop-blur-sm" />
              <svg
                className="relative w-9 h-9 text-slate-500 dark:text-slate-400"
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
              <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100 tracking-tight">
                Something went wrong
              </h1>
              <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed max-w-xs mx-auto">
                We encountered an unexpected issue while loading this view.
                Please try refreshing or come back shortly.
              </p>
            </div>

            <div className="flex flex-col gap-2.5 w-full">
              <button
                onClick={() => { this.setState({ error: null }); window.history.back(); }}
                className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-card text-foreground text-sm font-semibold hover:bg-muted active:scale-[0.97] transition-all"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>
                </svg>
                Go Back
              </button>
              <button
                onClick={() => { this.setState({ error: null }); window.location.href = "/dashboard"; }}
                className="w-full inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-sm font-semibold hover:opacity-85 active:scale-[0.97] transition-all shadow-sm"
              >
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                  <path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                  <path d="M3 21v-5h5" />
                </svg>
                Go to Dashboard
              </button>
            </div>

            <p className="text-caption text-slate-400 dark:text-slate-600 mt-1">
              If the problem persists, please contact support.
            </p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// ── App Lock (inlined — no separate file) ────────────────────────────────────
// Lock timeout driven by user preference stored in localStorage
// Modes: "immediately" | "1min" | "5min" | "10min" | "never"

type Props = { onUnlocked: () => void };

function getLockAfterMs(): number | null {
  // Default to the most secure option (lock immediately on leaving the app).
  const mode = localStorage.getItem("pulsepay_lock_mode") ?? "immediately";
  if (mode === "immediately") return 0;
  if (mode === "1min")  return 1 * 60 * 1000;
  if (mode === "5min")  return 5 * 60 * 1000;
  if (mode === "10min") return 10 * 60 * 1000;
  if (mode === "never") return null;
  return 0;
}

function useAppLock() {
  const [isLocked, setIsLocked] = useState(false);
  const bgTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hiddenAt = useRef<number | null>(null);
  const lock = useCallback(() => setIsLocked(true), []);
  const unlock = useCallback(() => { setIsLocked(false); hiddenAt.current = null; }, []);

  useEffect(() => {
    const ms = getLockAfterMs();
    // "never" mode — no lock at all
    if (ms === null) return;
    // Capture the non-null value so TypeScript knows it's a number in the closure
    const msValue: number = ms;

    function onVisibility() {
      if (document.visibilityState === "hidden") {
        hiddenAt.current = Date.now();
        if (msValue === 0) {
          // "immediately" — lock the instant the app is hidden
          lock();
        } else {
          bgTimer.current = setTimeout(lock, msValue);
        }
      } else {
        if (bgTimer.current) clearTimeout(bgTimer.current);
        // If hidden long enough, lock on return
        if (hiddenAt.current !== null && msValue > 0) {
          if (Date.now() - hiddenAt.current >= msValue) lock();
        }
      }
    }

    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (bgTimer.current) clearTimeout(bgTimer.current);
    };
  }, [lock]);

  return { isLocked, unlock };
}

function AppLockScreen({ onUnlocked }: Props) {
  const [digits, setDigits] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricLoading, setBiometricLoading] = useState(false);
  const [hasPin, setHasPin] = useState(true);

  useEffect(() => {
    // Check if biometric is available
    (async () => {
      try {
        if (window.PublicKeyCredential) {
          const ok = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
          setBiometricAvailable(ok);
        }
      } catch {}
    })();
  }, []);

  // ── WebAuthn / Biometric unlock ────────────────────────────────────────
  async function tryBiometric(): Promise<boolean> {
    try {
      if (!window.PublicKeyCredential) return false;
      const ok = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      if (!ok) return false;

      // Use a simple get() credential assertion to verify the platform authenticator.
      // We use a random challenge — the goal is just to confirm the user's identity
      // locally (FaceID / Fingerprint); no server-side verification needed for app unlock.
      const challenge = new Uint8Array(32);
      window.crypto.getRandomValues(challenge);

      const credential = await navigator.credentials.get({
        publicKey: {
          challenge,
          timeout: 60000,
          userVerification: "required",
          rpId: window.location.hostname,
          allowCredentials: [], // any registered credential on this device
        },
      });

      return !!credential;
    } catch (err: any) {
      // User cancelled or no credential registered
      console.warn("Biometric error:", err?.message || err);
      return false;
    }
  }

  async function handleBiometric() {
    setBiometricLoading(true);
    setError("");
    const success = await tryBiometric();
    setBiometricLoading(false);
    if (success) {
      onUnlocked();
    } else {
      setError("Biometric failed or not set up. Enter your PIN instead.");
    }
  }

  async function submitPin(pin: string) {
    setLoading(true);
    setError("");
    try {
      const res = await apiRequest("POST", "/api/pin/verify", { pin });
      const data = await res.json();
      if (data.valid || data.noPinSet) {
        onUnlocked();
        return;
      }
      if (data.locked) {
        setError("Too many wrong attempts. Access locked for 24 hours.");
        setDigits([]);
        setLoading(false);
        return;
      }
      setError(data.attemptsLeft != null
        ? `Incorrect PIN. ${data.attemptsLeft} attempt${data.attemptsLeft !== 1 ? "s" : ""} remaining.`
        : data.error || "Incorrect PIN. Try again.");
      setDigits([]);
    } catch (e: any) {
      setError(e?.message || "Could not verify. Check your connection.");
      setDigits([]);
    }
    setLoading(false);
  }

  function pressDigit(d: string) {
    if (loading) return;
    const next = [...digits, d];
    setDigits(next);
    if (next.length === 4) submitPin(next.join(""));
  }

  function backspace() {
    setDigits(d => d.slice(0, -1));
    setError("");
  }

  const pad = ["1","2","3","4","5","6","7","8","9","","0","⌫"];

  return (
    <div className="fixed inset-0 z-[9999] bg-background flex flex-col items-center justify-center px-6">
      <div className="w-full max-w-xs text-center">
        {/* Icon */}
        <div className="w-20 h-20 rounded-3xl bg-primary/10 flex items-center justify-center mx-auto mb-6">
          <ShieldCheck className="w-10 h-10 text-primary" />
        </div>

        <h1 className="text-2xl font-bold text-foreground mb-1">App Locked</h1>
        <p className="text-sm text-muted-foreground mb-8">
          {biometricAvailable ? "Use your fingerprint or Face ID, or enter your PIN" : "Enter your PIN to continue"}
        </p>

        {/* Biometric button */}
        {biometricAvailable && (
          <button
            onClick={handleBiometric}
            disabled={biometricLoading || loading}
            className="w-full mb-6 flex items-center justify-center gap-3 py-4 rounded-2xl border-2 border-primary/30 bg-primary/5 hover:bg-primary/10 active:scale-[0.98] transition-all"
          >
            {biometricLoading
              ? <Loader2 className="w-6 h-6 animate-spin text-primary" />
              : <Fingerprint className="w-6 h-6 text-primary" />}
            <span className="font-semibold text-primary">
              {biometricLoading ? "Verifying..." : "Use Fingerprint / Face ID"}
            </span>
          </button>
        )}

        {/* PIN dots */}
        <div className="flex justify-center gap-4 mb-6">
          {[0,1,2,3].map(i => (
            <div key={i} className={`w-3.5 h-3.5 rounded-full border-2 transition-all duration-150 ${
              i < digits.length ? "bg-primary border-primary scale-110" : "border-border bg-transparent"
            }`} />
          ))}
        </div>

        {/* Error */}
        {error && (
          <p className="text-xs text-destructive font-medium mb-4 px-2">{error}</p>
        )}

        {loading && (
          <div className="flex justify-center mb-4">
            <Loader2 className="w-5 h-5 animate-spin text-primary" />
          </div>
        )}

        {/* Keypad */}
        {!loading && (
          <div className="grid grid-cols-3 gap-3">
            {pad.map((key, i) => {
              if (key === "") return <div key={i} />;
              if (key === "⌫") return (
                <button key={i} onClick={backspace}
                  className="h-14 rounded-2xl flex items-center justify-center text-muted-foreground hover:bg-muted active:scale-95 transition-all">
                  <svg width="20" height="16" viewBox="0 0 20 16" fill="none">
                    <path d="M7 1L1 8l6 7h12V1H7z" stroke="currentColor" strokeWidth="1.5" fill="none"/>
                    <path d="M12 5l4 6M16 5l-4 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </button>
              );
              return (
                <button key={i} onClick={() => pressDigit(key)}
                  className="h-14 rounded-2xl bg-card border border-border/60 text-xl font-semibold text-foreground hover:bg-muted active:scale-95 transition-all shadow-sm">
                  {key}
                </button>
              );
            })}
          </div>
        )}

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
    const storedUserId = sessionStorage.getItem("adminUserId") || localStorage.getItem("adminUserId") || "";
    const url = `https://pulsepay.com.ng/api/admin/session${storedUserId ? `?userId=${encodeURIComponent(storedUserId)}` : ""}`;
    fetch(url, { credentials: "include" })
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
        sessionStorage.removeItem("adminUserId"); localStorage.removeItem("adminUserId");
        sessionStorage.removeItem("adminToken"); localStorage.removeItem("adminToken");
      } catch (_) {}
      window.location.replace("/admin-login");
    }
  }, [adminState]);

  // Conditional UI — only after all hooks are declared
  if (adminState === "checking" || adminState === "denied") {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#0a0a12]">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-500"></div>
      </div>
    );
  }

  return <Component />;
}

function ProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const { isAuthenticated, isLoading, user } = useAuth();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const [warnShown, setWarnShown] = useState(false);
  const { isLocked, unlock } = useAppLock();

  useInactivityLogout({
    disabled: !isAuthenticated,
    onWarning: () => {
      if (!warnShown) {
        setWarnShown(true);
        toast({
          title: "Still there?",
          description: "You'll be signed out in 1 minute due to inactivity.",
          duration: 10000,
        });
      }
    },
    onLogout: () => setWarnShown(false),
  });


  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      // replace() removes the protected URL from history so back-button cannot return to it
      navigate("/login");
    }
  }, [isLoading, isAuthenticated, navigate]);

  if (isAuthenticated && isLocked) {
    return <AppLockScreen onUnlocked={unlock} />;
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
        <div className="w-16 h-16 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center text-red-500 text-3xl">!</div>
        <h1 className="text-2xl font-bold">Account Suspended</h1>
        <p className="text-muted-foreground max-w-sm">Your account has been suspended. Please contact support for assistance.</p>
        <div className="flex gap-3 mt-4">
          <button
            onClick={() => { navigate("/support"); }}
            className="px-6 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:opacity-90 transition-opacity"
            data-testid="button-contact-support-suspended"
          >
            Contact Support
          </button>
          <button
            onClick={() => { navigate("/login"); }}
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

  return <Component />;
}

// Detect if this is an admin-only deployment (Vercel / non-Railway)
// On Railway (pulsepay.com.ng), the full app runs normally.
// On Vercel admin portal, / should redirect to /admin-login.
const _hostname = typeof window !== "undefined" ? window.location.hostname : "";
const _isAdminHost =
  _hostname.endsWith(".vercel.app") ||
  _hostname === "admin.pulsepay.com.ng" ||
  import.meta.env.VITE_API_BASE_URL === "https://pulsepay.com.ng";

function AdminRedirect() {
  // Redirect root to admin-login on the admin portal deployment
  window.location.replace("/admin-login");
  return null;
}

function Router() {
  const [location] = useLocation();
  return (
    <div key={location} className="animate-in fade-in slide-in-from-bottom-1 duration-300 ease-out">
    <Switch>
      <Route path="/" component={_isAdminHost ? AdminRedirect : Home} />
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
      <Route path="/dashboard"><ProtectedRoute component={Dashboard} /></Route>
      <Route path="/airtime"><ProtectedRoute component={Airtime} /></Route>
      <Route path="/data"><ProtectedRoute component={DataTopup} /></Route>
      <Route path="/electricity"><ProtectedRoute component={Electricity} /></Route>
      <Route path="/cable"><ProtectedRoute component={CableTV} /></Route>
      <Route path="/transactions"><ProtectedRoute component={Transactions} /></Route>
      <Route path="/subscriptions"><ProtectedRoute component={Subscriptions} /></Route>
      <Route path="/support" component={Support} />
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
      <Route path="/payments"><ProtectedRoute component={Payments} /></Route>
      <Route path="/more"><ProtectedRoute component={More} /></Route>
      <Route path="/security-center"><ProtectedRoute component={SecurityCenter} /></Route>
      <Route path="/notifications"><ProtectedRoute component={NotificationsPage} /></Route>
      <Route component={NotFound} />
    </Switch>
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

