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
  ArrowDownLeft,
  ChevronRight,
  Eye,
  EyeOff,
  TrendingUp,
  Sparkles,
  ArrowUpRight,
  ArrowLeftRight,
  PiggyBank,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { format } from "date-fns";
import { motion } from "framer-motion";
import { useAuth } from "@/hooks/use-auth";
import { useState, useEffect } from "react";

const quickActions = [
  { href: "/airtime", label: "Airtime", desc: "Buy airtime", icon: Smartphone, color: "bg-orange-500", light: "bg-orange-50 dark:bg-orange-950/30", text: "text-orange-500", shadow: "shadow-orange-500/20" },
  { href: "/data", label: "Data", desc: "Data bundles", icon: Wifi, color: "bg-blue-500", light: "bg-blue-50 dark:bg-blue-950/30", text: "text-blue-500", shadow: "shadow-blue-500/20" },
  { href: "/transfer", label: "Transfer", desc: "Send money", icon: ArrowLeftRight, color: "bg-indigo-500", light: "bg-indigo-50 dark:bg-indigo-950/30", text: "text-indigo-500", shadow: "shadow-indigo-500/20" },
  { href: "/add-funds", label: "Add Funds", desc: "Top up wallet", icon: PlusCircle, color: "bg-green-500", light: "bg-green-50 dark:bg-green-950/30", text: "text-green-500", shadow: "shadow-green-500/20" },
  { href: "/vault", label: "Vault", desc: "Save & earn", icon: PiggyBank, color: "bg-teal-500", light: "bg-teal-50 dark:bg-teal-950/30", text: "text-teal-500", shadow: "shadow-teal-500/20" },
  { href: "/electricity", label: "Electricity", desc: "Pay light bill", icon: Zap, color: "bg-yellow-500", light: "bg-yellow-50 dark:bg-yellow-950/30", text: "text-yellow-500", shadow: "shadow-yellow-500/20" },
  { href: "/cable", label: "Cable TV", desc: "DSTV, GOTV", icon: Tv, color: "bg-purple-500", light: "bg-purple-50 dark:bg-purple-950/30", text: "text-purple-500", shadow: "shadow-purple-500/20" },
  { href: "/subscriptions", label: "Subscriptions", desc: "Auto-renew", icon: CreditCard, color: "bg-pink-500", light: "bg-pink-50 dark:bg-pink-950/30", text: "text-pink-500", shadow: "shadow-pink-500/20" },
];

function getTxIcon(type: string) {
  if (type === "airtime") return Smartphone;
  if (type === "data") return Wifi;
  if (type === "electricity") return Zap;
  if (type === "cable") return Tv;
  if (type === "subscription") return CreditCard;
  return Receipt;
}

function getTxColor(type: string) {
  if (type === "airtime") return "bg-orange-100 text-orange-600 dark:bg-orange-900/30 dark:text-orange-400";
  if (type === "data") return "bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400";
  if (type === "electricity") return "bg-yellow-100 text-yellow-600 dark:bg-yellow-900/30 dark:text-yellow-400";
  if (type === "cable") return "bg-purple-100 text-purple-600 dark:bg-purple-900/30 dark:text-purple-400";
  if (type === "subscription") return "bg-pink-100 text-pink-600 dark:bg-pink-900/30 dark:text-pink-400";
  return "bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400";
}

export default function Dashboard() {
  const { user } = useAuth();
  const { data: walletData, isLoading: isWalletLoading, error: walletError } = useWallet();
  const wallet = walletData as any;
  const { data: transactions, isLoading: isTransactionsLoading, error: transactionsError } = useTransactions();

  const [showBalance, setShowBalance] = useState(() => {
    const saved = localStorage.getItem("pulsepay_show_balance");
    return saved === null ? true : saved === "true";
  });

  useEffect(() => {
    localStorage.setItem("pulsepay_show_balance", showBalance.toString());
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

  const recentTransactions = transactions?.slice(0, 6) || [];
  const balance = Number(wallet?.balance ?? 0);

  const getGreeting = () => {
    const h = new Date().getHours();
    if (h < 12) return "Good morning";
    if (h < 17) return "Good afternoon";
    return "Good evening";
  };

  return (
    <Layout>
      <div className="max-w-4xl mx-auto space-y-5 pb-8">

        {/* ── Greeting row ── */}
        <div className="flex items-center justify-between pt-1">
          <div>
            <p className="text-sm text-muted-foreground font-medium">{getGreeting()},</p>
            <h1 className="text-2xl lg:text-3xl font-bold text-foreground">
              {user?.firstName || "User"} 👋
            </h1>
          </div>
          <div className="hidden sm:flex items-center gap-2 px-4 py-2 bg-primary/10 border border-primary/20 rounded-full text-primary text-xs font-semibold">
            <Sparkles className="w-3.5 h-3.5" />
            Up to 5% off airtime
          </div>
        </div>

        {/* ── 1. Balance Card (full width) ── */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
        >
          <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-primary via-primary to-accent p-6 sm:p-8 text-white shadow-xl shadow-primary/20">
            <div className="absolute top-0 right-0 w-56 h-56 bg-white/10 rounded-full -mr-24 -mt-24 blur-3xl pointer-events-none" />
            <div className="absolute bottom-0 left-0 w-36 h-36 bg-white/10 rounded-full -ml-14 -mb-14 blur-2xl pointer-events-none" />

            <div className="relative z-10 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-6">
              <div className="flex-1">
                <div className="flex items-center gap-2 mb-4">
                  <div className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center backdrop-blur-sm">
                    <TrendingUp className="w-4 h-4 text-white" />
                  </div>
                  <span className="text-sm font-semibold text-white/80 uppercase tracking-wider">Spending Balance</span>
                  <button
                    onClick={() => setShowBalance(!showBalance)}
                    className="ml-auto sm:ml-2 p-1.5 rounded-full hover:bg-white/10 transition-colors"
                    data-testid="button-toggle-balance"
                  >
                    {showBalance ? <EyeOff className="w-4 h-4 text-white/70" /> : <Eye className="w-4 h-4 text-white/70" />}
                  </button>
                </div>

                <div className="mb-1">
                  {isWalletLoading ? (
                    <Skeleton className="h-12 w-44 bg-white/20" />
                  ) : (
                    <div className="text-4xl sm:text-5xl font-bold tracking-tight" data-testid="text-balance">
                      {showBalance ? `₦${balance.toLocaleString()}` : "₦ ••••••"}
                    </div>
                  )}
                  <p className="text-white/60 text-sm mt-1.5">Available to spend</p>
                </div>
              </div>

              <Link href="/add-funds">
                <button
                  className="flex items-center gap-2 px-5 py-2.5 bg-white/15 hover:bg-white/25 backdrop-blur-sm border border-white/20 rounded-full text-sm font-semibold text-white transition-all active:scale-95 shrink-0"
                  data-testid="button-add-funds"
                >
                  <PlusCircle className="w-4 h-4" />
                  Add Funds
                </button>
              </Link>
            </div>
          </div>
        </motion.div>

        {/* ── 2. Quick Services ── */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.08 }}
        >
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-bold text-foreground">Quick Services</h2>
          </div>

          <div className="grid grid-cols-3 sm:grid-cols-6 gap-3">
            {quickActions.map((action, i) => (
              <motion.div
                key={action.href}
                initial={{ opacity: 0, scale: 0.92 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ duration: 0.25, delay: 0.1 + i * 0.04 }}
              >
                <Link href={action.href}>
                  <div
                    className="flex flex-col items-center gap-2.5 p-3.5 rounded-2xl bg-card border border-border/60 hover:border-primary/30 hover:shadow-md hover:shadow-primary/5 cursor-pointer transition-all active:scale-95 group"
                    data-testid={`action-${action.label.toLowerCase().replace(/\s/g, "-")}`}
                  >
                    <div className={`w-11 h-11 rounded-2xl ${action.color} flex items-center justify-center shadow-md ${action.shadow} group-hover:scale-110 transition-transform`}>
                      <action.icon className="w-5 h-5 text-white" />
                    </div>
                    <span className="text-[11px] font-semibold text-foreground text-center leading-tight">{action.label}</span>
                  </div>
                </Link>
              </motion.div>
            ))}
          </div>
        </motion.div>

        {/* ── 3. Promo Card (compact, below Quick Services) ── */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.18 }}
        >
          <div className="rounded-2xl border border-border/60 bg-card px-5 py-4 flex items-center gap-4">
            <div className="w-9 h-9 rounded-xl bg-orange-100 dark:bg-orange-900/30 flex items-center justify-center shrink-0">
              <Smartphone className="w-4.5 h-4.5 text-orange-500" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold text-foreground leading-tight">Save on Airtime!</p>
              <p className="text-xs text-muted-foreground mt-0.5 leading-snug">
                Get <span className="text-primary font-semibold">5% discount</span> on every top-up for MTN, Glo, Airtel & 9mobile.
              </p>
            </div>
            <Link href="/airtime">
              <button
                className="flex items-center gap-1 text-xs font-semibold text-primary hover:underline shrink-0"
                data-testid="link-promo-airtime"
              >
                Buy Airtime <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </Link>
          </div>
        </motion.div>

        {/* ── 4. Recent Activity ── */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.24 }}
        >
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-bold text-foreground">Recent Activity</h2>
            <Link href="/transactions">
              <Button variant="ghost" size="sm" className="text-primary font-semibold hover:bg-primary/10 gap-1 text-sm" data-testid="link-view-history">
                See all <ChevronRight className="w-4 h-4" />
              </Button>
            </Link>
          </div>

          <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
            {isTransactionsLoading ? (
              <div className="divide-y divide-border/50">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="flex items-center gap-4 p-4">
                    <Skeleton className="w-11 h-11 rounded-xl shrink-0" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-1/3" />
                      <Skeleton className="h-3 w-1/5" />
                    </div>
                    <Skeleton className="h-4 w-16" />
                  </div>
                ))}
              </div>
            ) : recentTransactions.length === 0 ? (
              <div className="py-14 text-center text-muted-foreground">
                <div className="w-14 h-14 rounded-2xl bg-muted flex items-center justify-center mx-auto mb-3">
                  <Receipt className="w-7 h-7 opacity-40" />
                </div>
                <p className="font-semibold mb-1 text-sm">No transactions yet</p>
                <p className="text-xs">Start by buying airtime or data</p>
              </div>
            ) : (
              <div className="divide-y divide-border/50">
                {recentTransactions.map((t: any) => {
                  const isIncoming = t.type === "topup" || t.type === "credit";
                  const TxIcon = isIncoming ? ArrowDownLeft : getTxIcon(t.type);
                  const colorClass = isIncoming
                    ? "bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400"
                    : getTxColor(t.type);

                  return (
                    <div
                      key={t.id}
                      className="flex items-center justify-between p-4 hover:bg-muted/30 transition-colors"
                      data-testid={`tx-row-${t.id}`}
                    >
                      <div className="flex items-center gap-3">
                        <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${colorClass}`}>
                          <TxIcon className="w-4.5 h-4.5" />
                        </div>
                        <div>
                          <p className="font-semibold text-sm text-foreground">
                            {t.note || (isIncoming ? "Wallet Funded" : t.type.charAt(0).toUpperCase() + t.type.slice(1))}
                          </p>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {format(new Date(t.createdAt!), "MMM d, h:mm a")}
                          </p>
                        </div>
                      </div>
                      <div className="text-right">
                        <span className={`font-bold text-sm ${isIncoming ? "text-green-600" : "text-foreground"}`}>
                          {isIncoming ? "+" : "−"}₦{Number(t.amount).toLocaleString()}
                        </span>
                        <p className="text-[10px] text-muted-foreground mt-0.5 uppercase tracking-wider">
                          {isIncoming ? "Credit" : "Debit"}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </motion.div>

      </div>
    </Layout>
  );
}
