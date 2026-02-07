import { useWallet, useTransactions } from "@/hooks/use-wallet";
import { Layout } from "@/components/Layout";
import { Link } from "wouter";
import { 
  Smartphone,
  Wifi,
  Zap,
  Tv,
  PlusCircle,
  CreditCard,
  Receipt,
  UserCircle,
  Wallet as WalletIcon,
  ArrowUpRight,
  ArrowDownLeft,
  ChevronRight,
  Eye,
  EyeOff
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent } from "@/components/ui/card";
import { format } from "date-fns";
import { motion } from "framer-motion";
import { useAuth } from "@/hooks/use-auth";
import { useState, useEffect } from "react";
import { ThemeToggle } from "@/components/ThemeToggle";

export default function Dashboard() {
  const { user } = useAuth();
  const { data: walletData, isLoading: isWalletLoading, error: walletError } = useWallet();
  const wallet = walletData as any;
  const { data: transactions, isLoading: isTransactionsLoading, error: transactionsError } = useTransactions();
  
  const [showBalance, setShowBalance] = useState(() => {
    const saved = localStorage.getItem("paypulse_show_balance");
    return saved === null ? true : saved === "true";
  });

  useEffect(() => {
    localStorage.setItem("paypulse_show_balance", showBalance.toString());
  }, [showBalance]);

  if (walletError || transactionsError) {
    return (
      <Layout>
        <div className="p-8 text-center">
          <h2 className="text-2xl font-bold text-destructive mb-2">Error Loading Dashboard</h2>
          <p className="text-muted-foreground">{(walletError as Error)?.message || (transactionsError as Error)?.message}</p>
          <Button className="mt-4" onClick={() => window.location.reload()}>Retry</Button>
        </div>
      </Layout>
    );
  }

  const recentTransactions = transactions?.slice(0, 8) || [];

  const quickActions = [
    { href: "/airtime", label: "Airtime", icon: Smartphone, color: "bg-orange-500", shadow: "shadow-orange-500/20" },
    { href: "/data", label: "Data", icon: Wifi, color: "bg-blue-500", shadow: "shadow-blue-500/20" },
    { href: "/electricity", label: "Electricity", icon: Zap, color: "bg-yellow-500", shadow: "shadow-yellow-500/20" },
    { href: "/cable", label: "Cable TV", icon: Tv, color: "bg-purple-500", shadow: "shadow-purple-500/20" },
    { href: "/subscriptions", label: "Subs", icon: CreditCard, color: "bg-pink-500", shadow: "shadow-pink-500/20" },
    { href: "/add-funds", label: "Add Funds", icon: PlusCircle, color: "bg-green-500", shadow: "shadow-green-500/20" },
  ];

  return (
    <Layout>
      <div className="max-w-4xl mx-auto space-y-8">
        {/* Greeting */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold text-foreground">Welcome back, {user?.firstName || "User"}</h1>
            <p className="text-muted-foreground">Select a service to get started</p>
          </div>
        </div>

        {/* Spending Balance Card */}
        <Card className="bg-primary text-primary-foreground border-none overflow-hidden relative shadow-xl shadow-primary/20">
          <div className="absolute top-0 right-0 w-64 h-64 bg-white/10 rounded-full -mr-32 -mt-32 blur-3xl animate-pulse" />
          <CardContent className="p-8 relative z-10">
            <div className="flex flex-col space-y-6">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-primary-foreground/80">
                  <span className="text-sm font-medium tracking-wide uppercase">Spending Balance</span>
                  <Button 
                    variant="ghost" 
                    size="icon" 
                    className="h-8 w-8 hover:bg-white/10 text-primary-foreground/80 rounded-full"
                    onClick={() => setShowBalance(!showBalance)}
                  >
                    {showBalance ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </Button>
                </div>
              </div>
              
              <div className="text-5xl font-bold tracking-tighter">
                {showBalance ? `₦${Number(wallet?.balance || 5000).toLocaleString()}` : "••••••"}
              </div>

              <div className="pt-2">
                <Link href="/add-funds">
                  <Button variant="outline" className="bg-white/10 border-white/20 hover:bg-white/20 text-white rounded-full px-8 h-10 font-semibold transition-all hover:scale-105 active:scale-95">
                    <PlusCircle className="w-5 h-5 mr-2" />
                    Add Funds
                  </Button>
                </Link>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Quick Actions Grid */}
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4 md:gap-6">
          {quickActions.map((action) => (
            <Link key={action.href} href={action.href}>
              <Card className="hover-elevate cursor-pointer border-none shadow-sm h-full group bg-card active:scale-95 transition-all">
                <CardContent className="p-6 md:p-8 flex flex-col items-center text-center space-y-3">
                  <div className={`w-14 h-14 md:w-16 md:h-16 rounded-2xl ${action.color} text-white flex items-center justify-center shadow-lg ${action.shadow} group-hover:scale-110 transition-transform`}>
                    <action.icon className="w-7 h-7 md:w-8 md:h-8" />
                  </div>
                  <span className="font-bold text-sm md:text-lg">{action.label}</span>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>

        {/* Recent Activity */}
        <div className="space-y-4 pt-4">
          <div className="flex items-center justify-between px-2">
            <h3 className="text-xl font-bold">Recent Purchases</h3>
            <Link href="/transactions">
              <Button variant="ghost" size="sm" className="text-primary font-semibold hover:bg-primary/10">
                View History <ChevronRight className="w-4 h-4 ml-1" />
              </Button>
            </Link>
          </div>

          <Card className="border-none shadow-sm rounded-2xl overflow-hidden">
            <div className="divide-y divide-border/50">
              {isTransactionsLoading ? (
                [1, 2, 3].map((i) => (
                  <div key={i} className="p-4 flex items-center gap-4">
                    <Skeleton className="w-10 h-10 rounded-full" />
                    <div className="space-y-2 flex-1">
                      <Skeleton className="h-4 w-1/3" />
                      <Skeleton className="h-3 w-1/4" />
                    </div>
                  </div>
                ))
              ) : recentTransactions.length === 0 ? (
                <div className="p-12 text-center text-muted-foreground">
                  <Receipt className="w-12 h-12 mx-auto mb-4 opacity-20" />
                  <p>No activity yet</p>
                </div>
              ) : (
                recentTransactions.map((t) => {
                  const isIncoming = t.toWalletId === wallet?.id;
                  const isTopup = t.type === "topup" || t.type === "airtime" || t.type === "subscription";
                  
                  return (
                    <div key={t.id} className="p-4 hover:bg-muted/30 transition-colors flex items-center justify-between">
                      <div className="flex items-center gap-4">
                        <div className={`
                          w-10 h-10 rounded-xl flex items-center justify-center
                          ${isIncoming 
                            ? "bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400" 
                            : "bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400"
                          }
                        `}>
                          {isIncoming ? <ArrowDownLeft className="w-5 h-5" /> : (
                            t.type === "airtime" ? <Smartphone className="w-5 h-5" /> :
                            t.type === "subscription" ? <CreditCard className="w-5 h-5" /> :
                            <Receipt className="w-5 h-5" />
                          )}
                        </div>
                        <div>
                          <p className="font-semibold text-foreground text-sm">
                            {t.note || (isIncoming ? "Wallet Funded" : t.type.charAt(0).toUpperCase() + t.type.slice(1))}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {format(new Date(t.createdAt!), "MMM d, h:mm a")}
                          </p>
                        </div>
                      </div>
                      <div className="text-right">
                        <span className={`
                          font-bold text-sm
                          ${isIncoming ? "text-green-600" : "text-foreground"}
                        `}>
                          {isIncoming ? "+" : "-"}₦{Number(t.amount).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </Card>
        </div>
      </div>
    </Layout>
  );
}

