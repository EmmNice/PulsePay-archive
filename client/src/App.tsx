import { Switch, Route } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import Home from "@/pages/Home";
import SendMoney from "@/pages/SendMoney";
import Transactions from "@/pages/Transactions";
import Subscriptions from "@/pages/Subscriptions";
import RequestMoney from "@/pages/RequestMoney";
import Airtime from "@/pages/Airtime";
import DataTopup from "@/pages/DataTopup";
import Electricity from "@/pages/Electricity";
import CableTV from "@/pages/CableTV";
import FundWallet from "@/pages/FundWallet";
import { useAuth } from "@/hooks/use-auth";
import { useEffect } from "react";
import { useToast } from "@/hooks/use-toast";

// Protected Route wrapper
function ProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const { isAuthenticated, isLoading } = useAuth();
  const { toast } = useToast();

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      toast({
        title: "Unauthorized",
        description: "Please login to access this page",
        variant: "destructive"
      });
      setTimeout(() => window.location.href = "/api/login", 1000);
    }
  }, [isLoading, isAuthenticated, toast]);

  if (isLoading) return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
    </div>
  );
  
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

import { ThemeProvider } from "@/hooks/use-theme";

function Router() {
  return (
    <Switch>
      <Route path="/" component={Home} />
      <Route path="/fund">
        <ProtectedRoute component={FundWallet} />
      </Route>
      <Route path="/send">
        <ProtectedRoute component={SendMoney} />
      </Route>
      <Route path="/airtime">
        <ProtectedRoute component={Airtime} />
      </Route>
      <Route path="/data">
        <ProtectedRoute component={DataTopup} />
      </Route>
      <Route path="/electricity">
        <ProtectedRoute component={Electricity} />
      </Route>
      <Route path="/cable">
        <ProtectedRoute component={CableTV} />
      </Route>
      <Route path="/request">
        <ProtectedRoute component={RequestMoney} />
      </Route>
      <Route path="/transactions">
        <ProtectedRoute component={Transactions} />
      </Route>
      <Route path="/subscriptions">
        <ProtectedRoute component={Subscriptions} />
      </Route>
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <ThemeProvider defaultTheme="light" storageKey="paypulse-ui-theme">
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <Toaster />
          <Router />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

export default App;
