import { useAuth } from "@/hooks/use-auth";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { ArrowRight, ShieldCheck, Zap, Globe, Activity, Smartphone, Tv } from "lucide-react";
import Dashboard from "./Dashboard";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";

// If authenticated, show Dashboard. If not, show Landing Page.
export default function Home() {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
    </div>
  );

  if (isAuthenticated) {
    return <Dashboard />;
  }

  return (
    <div className="min-h-screen bg-background flex flex-col">
      {/* Navigation */}
      <header className="border-b border-border/40 backdrop-blur-sm sticky top-0 z-50">
        <div className="container mx-auto px-4 h-16 flex items-center justify-between">
          <Logo />
          <div className="flex items-center gap-4">
            <ThemeToggle />
            <a href="/api/login">
              <Button variant="ghost" className="font-medium">Login</Button>
            </a>
            <a href="/api/login">
              <Button className="rounded-full px-6">Get Started</Button>
            </a>
          </div>
        </div>
      </header>

      {/* Hero Section */}
      <main className="flex-1">
        <section className="py-20 lg:py-32 relative overflow-hidden">
          {/* Background blobs */}
          <div className="absolute top-0 right-0 -mr-32 -mt-32 w-96 h-96 bg-primary/10 rounded-full blur-3xl" />
          <div className="absolute bottom-0 left-0 -ml-32 -mb-32 w-96 h-96 bg-accent/10 rounded-full blur-3xl" />

          <div className="container mx-auto px-4 relative z-10 text-center">
            <h1 className="text-5xl lg:text-7xl font-display font-bold tracking-tight mb-6 bg-clip-text text-transparent bg-gradient-to-b from-foreground to-foreground/70">
              Recharge & Pay Bills Instantly – Save More with PayPulse
            </h1>
            <p className="text-xl text-muted-foreground max-w-2xl mx-auto mb-10">
              Recharge instantly, pay bills, buy data – no stress. PayPulse – Your Everyday VTU & Bill Payment App.
            </p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-4">
              <a href="/api/login">
                <Button size="lg" className="rounded-full text-lg h-14 px-8 shadow-xl shadow-primary/25">
                  Get Started
                </Button>
              </a>
              <a href="/api/login">
                <Button size="lg" variant="outline" className="rounded-full text-lg h-14 px-8 bg-background/50 backdrop-blur-sm border-border/50 hover:bg-background/80">
                  Login
                </Button>
              </a>
            </div>
          </div>
        </section>

        {/* Features */}
        <section className="py-20 bg-muted/30">
          <div className="container mx-auto px-4">
            <div className="grid md:grid-cols-3 gap-8">
              <div className="bg-card p-8 rounded-2xl shadow-sm border border-border/50">
                <div className="w-12 h-12 bg-green-100 dark:bg-green-900/30 text-green-600 rounded-xl flex items-center justify-center mb-6">
                  <Zap className="w-6 h-6" />
                </div>
                <h3 className="text-xl font-bold mb-2">Instant Utility Payments</h3>
                <p className="text-muted-foreground">Pay electricity bills and generate tokens instantly. No more waiting in lines.</p>
              </div>
              <div className="bg-card p-8 rounded-2xl shadow-sm border border-border/50">
                <div className="w-12 h-12 bg-blue-100 dark:bg-blue-900/30 text-blue-600 rounded-xl flex items-center justify-center mb-6">
                  <Smartphone className="w-6 h-6" />
                </div>
                <h3 className="text-xl font-bold mb-2">Airtime & Data</h3>
                <p className="text-muted-foreground">Top up airtime and data for all major networks in Nigeria with exclusive discounts.</p>
              </div>
              <div className="bg-card p-8 rounded-2xl shadow-sm border border-border/50">
                <div className="w-12 h-12 bg-purple-100 dark:bg-purple-900/30 text-purple-600 rounded-xl flex items-center justify-center mb-6">
                  <Tv className="w-6 h-6" />
                </div>
                <h3 className="text-xl font-bold mb-2">Cable TV Subscriptions</h3>
                <p className="text-muted-foreground">Renew your DSTV, GOTV, and Startimes subscriptions in seconds from your dashboard.</p>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border py-12">
        <div className="container mx-auto px-4 text-center text-muted-foreground">
          <p>&copy; 2025 PayPulse. All rights reserved.</p>
        </div>
      </footer>
    </div>
  );
}
