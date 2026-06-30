import { Switch, Route, useLocation } from "wouter";
import { queryClient, API_BASE } from "./lib/queryClient";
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
import Demo from "@/pages/Demo";
import { useAuth } from "@/hooks/use-auth";
import { useEffect, useState, Component } from "react";
import type { ReactNode } from "react";
import { ThemeProvider } from "@/hooks/use-theme";
import { AccountLockedModal } from "@/components/AccountLockedModal";
import { useInactivityLogout } from "@/hooks/use-inactivity-logout";
import { useAppLock } from "@/hooks/use-app-lock";
import { AppLockScreen } from "@/components/AppLockScreen";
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

            <button
              onClick={() => { this.setState({ error: null }); window.location.reload(); }}
              className="mt-1 inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-sm font-semibold hover:opacity-85 active:scale-[0.97] transition-all duration-150 shadow-sm"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                <path d="M21 3v5h-5" />
                <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                <path d="M3 21v-5h5" />
              </svg>
              Refresh App
            </button>

            <p className="text-[11px] text-slate-400 dark:text-slate-600 mt-1">
              If the problem persists, please contact support.
            </p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function AdminProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const { isAuthenticated, isLoading, user } = useAuth();
  const [, navigate] = useLocation();

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      navigate("/admin-login");
    }
    if (!isLoading && isAuthenticated && !user?.isAdmin && !user?.isSuperAdmin) {
      navigate("/admin-login");
    }
  }, [isLoading, isAuthenticated, user, navigate]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#0a0a12]">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-500"></div>
      </div>
    );
  }

  if (!isAuthenticated || (!user?.isAdmin && !user?.isSuperAdmin)) {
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

  // Show app lock screen if user has been away and app is locked
  if (isAuthenticated && isLocked) {
    return <AppLockScreen onUnlocked={unlock} />;
  }

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      // replace() removes the protected URL from history so back-button cannot return to it
      navigate("/login");
    }
  }, [isLoading, isAuthenticated, navigate]);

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

function Router() {
  return (
    <Switch>
      <Route path="/" component={Home} />
      <Route path="/login" component={Login} />
      <Route path="/signup" component={Signup} />
      <Route path="/forgot-password" component={ForgotPassword} />
      <Route path="/reset-password" component={ResetPassword} />
      <Route path="/privacy" component={Privacy} />
      <Route path="/terms" component={Terms} />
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
      <Route component={NotFound} />
    </Switch>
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

