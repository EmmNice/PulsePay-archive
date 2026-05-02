import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "wouter";
import { format } from "date-fns";
import {
  Users,
  ArrowLeftRight,
  HeadphonesIcon,
  TrendingUp,
  Smartphone,
  Wifi,
  Zap,
  Tv,
  CreditCard,
  Receipt,
  ArrowDownLeft,
  LayoutDashboard,
  Search,
  ChevronRight,
  BadgeCheck,
  AlertCircle,
  LogOut,
  Moon,
  Sun,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/use-auth";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";

type AdminTab = "overview" | "users" | "transactions" | "support";

function StatCard({
  icon: Icon,
  label,
  value,
  color,
  sub,
}: {
  icon: any;
  label: string;
  value: string | number;
  color: string;
  sub?: string;
}) {
  return (
    <div className="bg-card border border-border/60 rounded-2xl p-5">
      <div className="flex items-center justify-between mb-4">
        <div className={`w-11 h-11 rounded-xl flex items-center justify-center ${color}`}>
          <Icon className="w-5 h-5 text-white" />
        </div>
        <ChevronRight className="w-4 h-4 text-muted-foreground" />
      </div>
      <div className="text-2xl font-bold text-foreground">{value}</div>
      <div className="text-sm text-muted-foreground mt-0.5">{label}</div>
      {sub && <div className="text-xs text-primary font-medium mt-1">{sub}</div>}
    </div>
  );
}

function getTxIcon(type: string) {
  if (type === "airtime") return Smartphone;
  if (type === "data") return Wifi;
  if (type === "electricity") return Zap;
  if (type === "cable") return Tv;
  if (type === "subscription") return CreditCard;
  if (type === "topup") return ArrowDownLeft;
  return Receipt;
}

function getTxColor(type: string) {
  if (type === "airtime") return "bg-orange-100 text-orange-600 dark:bg-orange-900/20";
  if (type === "data") return "bg-blue-100 text-blue-600 dark:bg-blue-900/20";
  if (type === "electricity") return "bg-yellow-100 text-yellow-600 dark:bg-yellow-900/20";
  if (type === "cable") return "bg-purple-100 text-purple-600 dark:bg-purple-900/20";
  if (type === "subscription") return "bg-pink-100 text-pink-600 dark:bg-pink-900/20";
  if (type === "topup") return "bg-green-100 text-green-600 dark:bg-green-900/20";
  return "bg-muted text-muted-foreground";
}

export default function Admin() {
  const { user, logout } = useAuth();
  const [tab, setTab] = useState<AdminTab>("overview");
  const [search, setSearch] = useState("");

  const { data: stats, isLoading: statsLoading } = useQuery<{
    totalUsers: number;
    totalTransactions: number;
    totalVolume: string;
    totalSupportMessages: number;
  }>({ queryKey: ["/api/admin/stats"] });

  const { data: allUsers, isLoading: usersLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/users"],
    enabled: tab === "users" || tab === "overview",
  });

  const { data: allTxs, isLoading: txsLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/transactions"],
    enabled: tab === "transactions" || tab === "overview",
  });

  const { data: supportMsgs, isLoading: supportLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/support"],
    enabled: tab === "support",
  });

  const tabs: { key: AdminTab; label: string; icon: any }[] = [
    { key: "overview", label: "Overview", icon: LayoutDashboard },
    { key: "users", label: "Users", icon: Users },
    { key: "transactions", label: "Transactions", icon: ArrowLeftRight },
    { key: "support", label: "Support Msgs", icon: HeadphonesIcon },
  ];

  const filteredUsers = (allUsers ?? []).filter((u) =>
    !search ||
    u.email?.toLowerCase().includes(search.toLowerCase()) ||
    u.firstName?.toLowerCase().includes(search.toLowerCase())
  );

  const filteredTxs = (allTxs ?? []).filter((t) =>
    !search ||
    t.type?.toLowerCase().includes(search.toLowerCase()) ||
    t.note?.toLowerCase().includes(search.toLowerCase())
  );

  const filteredMsgs = (supportMsgs ?? []).filter((m) =>
    !search ||
    m.email?.toLowerCase().includes(search.toLowerCase()) ||
    m.subject?.toLowerCase().includes(search.toLowerCase()) ||
    m.message?.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="min-h-screen bg-muted/20 flex">
      {/* Sidebar */}
      <aside className="hidden lg:flex flex-col w-60 bg-card border-r border-border h-screen sticky top-0 shrink-0">
        <div className="px-5 pt-6 pb-4 border-b border-border/50">
          <Logo />
          <div className="mt-2 px-2 py-1 rounded-lg bg-primary/10 border border-primary/20 text-primary text-xs font-bold text-center">
            ADMIN PANEL
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              data-testid={`admin-tab-${t.key}`}
              className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all ${
                tab === t.key
                  ? "bg-primary text-primary-foreground shadow-md shadow-primary/20"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <t.icon className="w-4 h-4 shrink-0" />
              {t.label}
            </button>
          ))}
        </nav>

        <div className="p-4 border-t border-border/50 space-y-3">
          <ThemeToggle />
          <Link href="/">
            <button className="w-full flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground px-2 py-1.5 transition-colors">
              <LayoutDashboard className="w-4 h-4" />
              Back to App
            </button>
          </Link>
          <button
            onClick={() => logout()}
            className="w-full flex items-center gap-2 text-xs text-muted-foreground hover:text-destructive px-2 py-1.5 transition-colors"
          >
            <LogOut className="w-4 h-4" />
            Sign out
          </button>
          <div className="flex items-center gap-2 px-2 pt-1">
            {user?.profileImageUrl ? (
              <img src={user.profileImageUrl} className="w-7 h-7 rounded-full object-cover" alt="avatar" />
            ) : (
              <div className="w-7 h-7 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold">
                {(user?.firstName?.[0] || "A").toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <p className="text-xs font-semibold truncate">{user?.firstName || "Admin"}</p>
              <p className="text-[10px] text-muted-foreground truncate">{user?.email}</p>
            </div>
          </div>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        {/* Top bar */}
        <header className="sticky top-0 z-40 bg-card/80 backdrop-blur-md border-b border-border/60 px-4 lg:px-8 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="lg:hidden">
              <Logo />
            </div>
            <div className="hidden lg:block">
              <h1 className="text-lg font-bold">
                {tabs.find((t) => t.key === tab)?.label}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {/* Mobile tabs */}
            <div className="flex lg:hidden gap-1 overflow-x-auto">
              {tabs.map((t) => (
                <button
                  key={t.key}
                  onClick={() => setTab(t.key)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-all ${
                    tab === t.key
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <ThemeToggle />
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-8 space-y-6">

          {/* Search bar (for non-overview) */}
          {tab !== "overview" && (
            <div className="relative max-w-sm">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={`Search ${tab}...`}
                className="w-full pl-9 pr-4 py-2.5 rounded-xl border border-border bg-card text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                data-testid="input-admin-search"
              />
            </div>
          )}

          {/* OVERVIEW */}
          {tab === "overview" && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {statsLoading ? (
                  [1, 2, 3, 4].map((i) => (
                    <div key={i} className="bg-card border border-border/60 rounded-2xl p-5">
                      <Skeleton className="h-11 w-11 rounded-xl mb-4" />
                      <Skeleton className="h-7 w-20 mb-1" />
                      <Skeleton className="h-4 w-24" />
                    </div>
                  ))
                ) : (
                  <>
                    <StatCard icon={Users} label="Total Users" value={stats?.totalUsers ?? 0} color="bg-blue-500" />
                    <StatCard icon={ArrowLeftRight} label="Transactions" value={stats?.totalTransactions ?? 0} color="bg-purple-500" />
                    <StatCard
                      icon={TrendingUp}
                      label="Total Volume"
                      value={`₦${Number(stats?.totalVolume ?? 0).toLocaleString()}`}
                      color="bg-green-500"
                    />
                    <StatCard icon={HeadphonesIcon} label="Support Msgs" value={stats?.totalSupportMessages ?? 0} color="bg-orange-500" />
                  </>
                )}
              </div>

              {/* Recent Users */}
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="flex items-center justify-between p-5 border-b border-border/50">
                  <h2 className="font-bold text-base">Recent Users</h2>
                  <button onClick={() => setTab("users")} className="text-xs text-primary font-semibold hover:underline">
                    View all
                  </button>
                </div>
                <div className="divide-y divide-border/50">
                  {usersLoading
                    ? [1, 2, 3].map((i) => (
                        <div key={i} className="flex items-center gap-3 p-4">
                          <Skeleton className="w-9 h-9 rounded-full" />
                          <div className="space-y-1.5 flex-1">
                            <Skeleton className="h-4 w-32" />
                            <Skeleton className="h-3 w-48" />
                          </div>
                        </div>
                      ))
                    : (allUsers ?? []).slice(0, 5).map((u: any) => (
                        <div key={u.id} className="flex items-center gap-3 p-4">
                          <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0">
                            {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold truncate">{u.firstName || "—"} {u.lastName || ""}</p>
                            <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-sm font-bold">₦{Number(u.balance).toLocaleString()}</p>
                            <p className="text-[10px] text-muted-foreground">balance</p>
                          </div>
                        </div>
                      ))}
                </div>
              </div>

              {/* Recent Transactions */}
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="flex items-center justify-between p-5 border-b border-border/50">
                  <h2 className="font-bold text-base">Recent Transactions</h2>
                  <button onClick={() => setTab("transactions")} className="text-xs text-primary font-semibold hover:underline">
                    View all
                  </button>
                </div>
                <div className="divide-y divide-border/50">
                  {txsLoading
                    ? [1, 2, 3].map((i) => (
                        <div key={i} className="flex items-center gap-3 p-4">
                          <Skeleton className="w-10 h-10 rounded-xl" />
                          <div className="space-y-1.5 flex-1">
                            <Skeleton className="h-4 w-40" />
                            <Skeleton className="h-3 w-24" />
                          </div>
                          <Skeleton className="h-4 w-16" />
                        </div>
                      ))
                    : (allTxs ?? []).slice(0, 6).map((t: any) => {
                        const TxIcon = getTxIcon(t.type);
                        return (
                          <div key={t.id} className="flex items-center gap-3 p-4">
                            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${getTxColor(t.type)}`}>
                              <TxIcon className="w-4 h-4" />
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-semibold truncate">{t.note || t.type}</p>
                              <p className="text-xs text-muted-foreground">{t.createdAt ? format(new Date(t.createdAt), "MMM d, h:mm a") : "—"}</p>
                            </div>
                            <div className="text-right shrink-0">
                              <p className="text-sm font-bold">₦{Number(t.amount).toLocaleString()}</p>
                              <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-semibold ${t.status === "completed" ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" : "bg-yellow-100 text-yellow-700"}`}>
                                {t.status}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                </div>
              </div>
            </div>
          )}

          {/* USERS */}
          {tab === "users" && (
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
              <div className="p-5 border-b border-border/50 flex items-center justify-between">
                <h2 className="font-bold text-base">All Users ({filteredUsers.length})</h2>
              </div>
              {usersLoading ? (
                <div className="divide-y divide-border/50">
                  {[1, 2, 3, 4, 5].map((i) => (
                    <div key={i} className="flex items-center gap-3 p-4">
                      <Skeleton className="w-10 h-10 rounded-full shrink-0" />
                      <div className="space-y-1.5 flex-1">
                        <Skeleton className="h-4 w-36" />
                        <Skeleton className="h-3 w-48" />
                      </div>
                      <Skeleton className="h-5 w-20" />
                    </div>
                  ))}
                </div>
              ) : filteredUsers.length === 0 ? (
                <div className="py-16 text-center text-muted-foreground">
                  <Users className="w-10 h-10 mx-auto mb-3 opacity-30" />
                  <p>No users found</p>
                </div>
              ) : (
                <div className="divide-y divide-border/50">
                  {filteredUsers.map((u: any) => (
                    <div key={u.id} className="flex items-center gap-3 p-4 hover:bg-muted/30 transition-colors" data-testid={`admin-user-${u.id}`}>
                      <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm shrink-0">
                        {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-semibold truncate">{u.firstName || "—"} {u.lastName || ""}</p>
                          <BadgeCheck className="w-3.5 h-3.5 text-primary shrink-0" />
                        </div>
                        <p className="text-xs text-muted-foreground truncate">{u.email || "No email"}</p>
                        {u.createdAt && (
                          <p className="text-[10px] text-muted-foreground/60 mt-0.5">
                            Joined {format(new Date(u.createdAt), "MMM d, yyyy")}
                          </p>
                        )}
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-bold">₦{Number(u.balance).toLocaleString()}</p>
                        <p className="text-[10px] text-muted-foreground">wallet</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TRANSACTIONS */}
          {tab === "transactions" && (
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
              <div className="p-5 border-b border-border/50">
                <h2 className="font-bold text-base">All Transactions ({filteredTxs.length})</h2>
              </div>
              {txsLoading ? (
                <div className="divide-y divide-border/50">
                  {[1, 2, 3, 4, 5].map((i) => (
                    <div key={i} className="flex items-center gap-3 p-4">
                      <Skeleton className="w-10 h-10 rounded-xl shrink-0" />
                      <div className="space-y-1.5 flex-1">
                        <Skeleton className="h-4 w-48" />
                        <Skeleton className="h-3 w-24" />
                      </div>
                      <Skeleton className="h-5 w-16" />
                    </div>
                  ))}
                </div>
              ) : filteredTxs.length === 0 ? (
                <div className="py-16 text-center text-muted-foreground">
                  <ArrowLeftRight className="w-10 h-10 mx-auto mb-3 opacity-30" />
                  <p>No transactions found</p>
                </div>
              ) : (
                <div className="divide-y divide-border/50">
                  {filteredTxs.map((t: any) => {
                    const TxIcon = getTxIcon(t.type);
                    return (
                      <div key={t.id} className="flex items-center gap-3 p-4 hover:bg-muted/30 transition-colors" data-testid={`admin-tx-${t.id}`}>
                        <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${getTxColor(t.type)}`}>
                          <TxIcon className="w-5 h-5" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold truncate">{t.note || t.type}</p>
                          <p className="text-xs text-muted-foreground">
                            {t.createdAt ? format(new Date(t.createdAt), "MMM d, yyyy · h:mm a") : "—"} · ID #{t.id}
                          </p>
                        </div>
                        <div className="text-right shrink-0 space-y-1">
                          <p className="text-sm font-bold">₦{Number(t.amount).toLocaleString()}</p>
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${
                            t.status === "completed"
                              ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                              : t.status === "pending"
                              ? "bg-yellow-100 text-yellow-700"
                              : "bg-red-100 text-red-700"
                          }`}>
                            {t.status}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* SUPPORT */}
          {tab === "support" && (
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
              <div className="p-5 border-b border-border/50">
                <h2 className="font-bold text-base">Support Messages ({filteredMsgs.length})</h2>
              </div>
              {supportLoading ? (
                <div className="divide-y divide-border/50">
                  {[1, 2, 3].map((i) => (
                    <div key={i} className="p-5 space-y-2">
                      <Skeleton className="h-4 w-48" />
                      <Skeleton className="h-3 w-32" />
                      <Skeleton className="h-12 w-full" />
                    </div>
                  ))}
                </div>
              ) : filteredMsgs.length === 0 ? (
                <div className="py-16 text-center text-muted-foreground">
                  <HeadphonesIcon className="w-10 h-10 mx-auto mb-3 opacity-30" />
                  <p>No support messages</p>
                </div>
              ) : (
                <div className="divide-y divide-border/50">
                  {filteredMsgs.map((m: any) => (
                    <div key={m.id} className="p-5 hover:bg-muted/30 transition-colors" data-testid={`admin-support-${m.id}`}>
                      <div className="flex items-start justify-between gap-3 mb-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <p className="text-sm font-bold">{m.email}</p>
                            <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-semibold">{m.subject}</span>
                          </div>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {m.createdAt ? format(new Date(m.createdAt), "MMM d, yyyy · h:mm a") : "—"}
                          </p>
                        </div>
                        <AlertCircle className="w-4 h-4 text-orange-400 shrink-0 mt-0.5" />
                      </div>
                      <p className="text-sm text-foreground/80 leading-relaxed bg-muted/40 rounded-xl p-3">{m.message}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
