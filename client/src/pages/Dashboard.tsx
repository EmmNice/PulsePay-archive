import { useWallet, useTransactions } from "@/hooks/use-wallet";
import { Layout } from "@/components/Layout";
import { Link } from "wouter";
import { 
  ArrowUpRight, 
  ArrowDownLeft, 
  Wallet as WalletIcon, 
  Plus, 
  CreditCard,
  TrendingUp,
  Activity,
  Receipt,
  UserCircle,
  Send as SendHorizontal
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { format } from "date-fns";
import { motion } from "framer-motion";

export default function Dashboard() {
  const { data: walletData, isLoading: isWalletLoading, error: walletError } = useWallet();
  const wallet = walletData as any;
  const { data: transactions, isLoading: isTransactionsLoading, error: transactionsError } = useTransactions();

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

  // Calculate some basic stats
  const recentTransactions = transactions?.slice(0, 5) || [];
  const income = transactions
    ?.filter(t => t.toWalletId === wallet?.id && t.type !== 'request')
    .reduce((acc, t) => acc + Number(t.amount), 0) || 0;
  
  const expenses = transactions
    ?.filter(t => t.fromWalletId === wallet?.id)
    .reduce((acc, t) => acc + Number(t.amount), 0) || 0;

  return (
    <Layout>
      <div className="space-y-8">
        {/* Header Section */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-display font-bold text-foreground">Overview</h1>
            <p className="text-muted-foreground mt-1">Welcome back to your financial dashboard.</p>
          </div>
          <div className="flex items-center gap-3">
            <Link href="/send">
              <Button className="rounded-xl shadow-lg shadow-primary/20 bg-primary hover:bg-primary/90">
                <SendHorizontal className="w-4 h-4 mr-2" />
                Send Money
              </Button>
            </Link>
            <Link href="/request">
              <Button variant="outline" className="rounded-xl border-border bg-card">
                <ArrowDownLeft className="w-4 h-4 mr-2" />
                Request
              </Button>
            </Link>
          </div>
        </div>

        {/* Main Balance Card & Quick Stats */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Balance Card */}
          <motion.div 
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
            className="lg:col-span-2 p-8 rounded-3xl bg-gradient-to-br from-primary via-primary/90 to-blue-600 text-white shadow-xl shadow-primary/25 relative overflow-hidden"
          >
            {/* Background pattern */}
            <div className="absolute top-0 right-0 -mr-16 -mt-16 w-64 h-64 rounded-full bg-white/10 blur-3xl" />
            <div className="absolute bottom-0 left-0 -ml-16 -mb-16 w-64 h-64 rounded-full bg-black/10 blur-3xl" />

            <div className="relative z-10 flex flex-col justify-between h-full min-h-[180px]">
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-primary-foreground/80 font-medium mb-1">Total Balance</p>
                  {isWalletLoading ? (
                    <Skeleton className="h-12 w-48 bg-white/20" />
                  ) : (
                    <h2 className="text-5xl font-display font-bold tracking-tight">
                      ${Number(wallet?.balance).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                    </h2>
                  )}
                </div>
                <div className="p-3 bg-white/10 backdrop-blur-sm rounded-2xl">
                  <WalletIcon className="w-8 h-8 text-white" />
                </div>
              </div>

              <div className="flex gap-8 mt-8">
                <div>
                  <div className="flex items-center gap-2 mb-1 text-primary-foreground/70">
                    <div className="p-1 rounded-full bg-white/20">
                      <ArrowDownLeft className="w-3 h-3" />
                    </div>
                    <span className="text-sm">Income</span>
                  </div>
                  <p className="text-xl font-bold">${income.toLocaleString()}</p>
                </div>
                <div>
                  <div className="flex items-center gap-2 mb-1 text-primary-foreground/70">
                    <div className="p-1 rounded-full bg-white/20">
                      <ArrowUpRight className="w-3 h-3" />
                    </div>
                    <span className="text-sm">Expenses</span>
                  </div>
                  <p className="text-xl font-bold">${expenses.toLocaleString()}</p>
                </div>
              </div>
            </div>
          </motion.div>

          {/* Quick Actions / Stats */}
          <div className="grid grid-rows-2 gap-6">
            <Card className="rounded-2xl border-none shadow-sm hover:shadow-md transition-shadow">
              <CardContent className="p-6 flex items-center justify-between">
                <div>
                  <p className="text-sm text-muted-foreground font-medium mb-2">Active Subscriptions</p>
                  <h3 className="text-3xl font-bold font-display">
                    {wallet?.subscriptions?.filter((s: any) => s.isActive).length || 0}
                  </h3>
                </div>
                <div className="w-12 h-12 rounded-xl bg-accent/10 flex items-center justify-center text-accent">
                  <CreditCard className="w-6 h-6" />
                </div>
              </CardContent>
            </Card>
            
            <Card className="rounded-2xl border-none shadow-sm hover:shadow-md transition-shadow group cursor-pointer bg-gradient-to-br from-card to-muted/50">
              <CardContent className="p-6 flex items-center justify-between">
                <div>
                  <p className="text-sm text-muted-foreground font-medium mb-2">Monthly Activity</p>
                  <div className="flex items-center gap-2">
                    <TrendingUp className="w-5 h-5 text-green-500" />
                    <span className="text-green-500 font-bold text-lg">+12.5%</span>
                  </div>
                </div>
                <div className="w-12 h-12 rounded-xl bg-green-500/10 flex items-center justify-center text-green-500 group-hover:bg-green-500 group-hover:text-white transition-colors">
                  <Activity className="w-6 h-6" />
                </div>
              </CardContent>
            </Card>
          </div>
        </div>

        {/* Recent Transactions */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="lg:col-span-2 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xl font-bold font-display">Recent Transactions</h3>
              <Link href="/transactions">
                <Button variant="ghost" className="text-primary hover:text-primary/80">View All</Button>
              </Link>
            </div>

            <Card className="border-border/50 shadow-sm rounded-2xl overflow-hidden">
              <div className="divide-y divide-border/50">
                {isTransactionsLoading ? (
                  [1, 2, 3].map((i) => (
                    <div key={i} className="p-4 flex items-center gap-4">
                      <Skeleton className="w-10 h-10 rounded-full" />
                      <div className="space-y-2 flex-1">
                        <Skeleton className="h-4 w-1/3" />
                        <Skeleton className="h-3 w-1/4" />
                      </div>
                      <Skeleton className="h-4 w-20" />
                    </div>
                  ))
                ) : recentTransactions.length === 0 ? (
                  <div className="p-12 text-center text-muted-foreground">
                    <Receipt className="w-12 h-12 mx-auto mb-4 opacity-20" />
                    <p>No transactions yet</p>
                  </div>
                ) : (
                  recentTransactions.map((t) => {
                    const isIncoming = t.toWalletId === wallet?.id;
                    const isSubscription = t.type === 'subscription';
                    
                    return (
                      <div key={t.id} className="p-4 hover:bg-muted/30 transition-colors flex items-center justify-between group">
                        <div className="flex items-center gap-4">
                          <div className={`
                            w-10 h-10 rounded-full flex items-center justify-center shadow-sm
                            ${isIncoming 
                              ? "bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400" 
                              : "bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400"
                            }
                          `}>
                            {isIncoming ? <ArrowDownLeft className="w-5 h-5" /> : <ArrowUpRight className="w-5 h-5" />}
                          </div>
                          <div>
                            <p className="font-semibold text-foreground">
                              {isSubscription 
                                ? "Subscription Payment" 
                                : t.note || (isIncoming ? "Received Money" : "Sent Money")
                              }
                            </p>
                            <p className="text-sm text-muted-foreground">
                              {format(new Date(t.createdAt!), "MMM d, yyyy • h:mm a")}
                            </p>
                          </div>
                        </div>
                          <div className="text-right">
                            <span className={`
                              font-bold text-lg font-mono block
                              ${isIncoming ? "text-green-600" : "text-foreground"}
                            `}>
                              {isIncoming ? "+" : "-"}${Number(t.amount).toLocaleString()}
                            </span>
                            <span className="text-xs text-muted-foreground capitalize bg-muted px-2 py-0.5 rounded-full">
                              {t.type}
                            </span>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </Card>
            </div>

            {/* Quick Transfer Widget */}
            <div>
               <h3 className="text-xl font-bold font-display mb-4">Quick Transfer</h3>
               <Card className="border-none shadow-lg bg-gradient-to-b from-card to-muted/20">
                  <CardContent className="p-6">
                    <div className="flex gap-2 overflow-x-auto pb-4 mb-4 scrollbar-hide">
                      <div className="flex flex-col items-center gap-2 min-w-[64px]">
                        <Button variant="outline" className="w-12 h-12 rounded-full border-dashed border-2 border-primary/30 p-0">
                          <Plus className="w-5 h-5 text-primary" />
                        </Button>
                        <span className="text-xs font-medium">Add</span>
                      </div>
                      {/* Placeholder recent contacts */}
                      {[1,2,3].map(i => (
                        <div key={i} className="flex flex-col items-center gap-2 min-w-[64px] cursor-pointer opacity-50 hover:opacity-100 transition-opacity">
                           <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center border border-border">
                             <UserCircle className="w-6 h-6 text-muted-foreground" />
                           </div>
                           <span className="text-xs text-muted-foreground">User {i}</span>
                        </div>
                      ))}
                    </div>
                  
                  <div className="space-y-4">
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground font-bold">$</span>
                      <input 
                        className="w-full bg-background border border-border rounded-xl pl-8 pr-4 py-3 text-lg font-bold focus:ring-2 focus:ring-primary/20 focus:border-primary outline-none transition-all"
                        placeholder="0.00"
                        type="number"
                      />
                    </div>
                    <Link href="/send">
                      <Button className="w-full rounded-xl py-6 font-semibold shadow-lg shadow-primary/20">
                        Send Now
                      </Button>
                    </Link>
                  </div>
                </CardContent>
             </Card>
          </div>
        </div>
      </div>
    </Layout>
  );
}

