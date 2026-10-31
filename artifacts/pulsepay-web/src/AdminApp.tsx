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
import { StepUpDialog } from "@/components/admin/StepUpDialog";

const Admin = lazy(() => import("@/pages/Admin"));
const AdminLogin = lazy(() => import("@/pages/AdminLogin"));
const AcceptAdminInvite = lazy(() => import("@/pages/AcceptAdminInvite"));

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

function endAdminSession(): void {
  try {
    sessionStorage.removeItem("staffAccountId");
    sessionStorage.removeItem("staffToken");
    sessionStorage.removeItem("staffChallenge");
    sessionStorage.removeItem("adminUserId");
    sessionStorage.removeItem("adminToken");
    sessionStorage.removeItem("adminChallenge");
    localStorage.removeItem("adminUserId");
    localStorage.removeItem("adminToken");
  } catch {
  }
  window.location.replace("/admin-login");
}

function AdminProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const [adminState, setAdminState] = useState<"checking" | "ok" | "denied">("checking");

  useEffect(() => {
    let cancelled = false;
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
        {}
        <Route path="/" component={AdminLogin} />
        <Route path="/admin-login" component={AdminLogin} />
        <Route path="/admin/accept-invite" component={AcceptAdminInvite} />
        <Route path="/admin">
          <AdminProtectedRoute component={Admin} />
        </Route>
        {}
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
            <StepUpDialog />
            <AdminRouter />
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </AdminErrorBoundary>
  );
}

export default AdminApp;
