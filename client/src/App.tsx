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
import { useAuth } from "@/hooks/use-auth";
import { useEffect, useState, Component } from "react";
import type { ReactNode } from "react";
import { ThemeProvider } from "@/hooks/use-theme";
import { AccountLockedModal } from "@/components/AccountLockedModal";
import { useInactivityLogout } from "@/hooks/use-inactivity-logout";
import { useToast } from "@/hooks/use-toast";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="flex flex-col items-center justify-center min-h-screen gap-4 p-6 text-center">
          <div className="w-16 h-16 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center text-red-500 text-3xl">!</div>
          <h1 className="text-xl font-bold">Something went wrong</h1>
          <p className="text-muted-foreground text-sm max-w-sm">An unexpected error occurred. Please refresh the page to continue.</p>
          <button
            onClick={() => { this.setState({ error: null }); window.location.reload(); }}
            className="px-5 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:opacity-90 transition-opacity"
          >
            Refresh page
          </button>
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
