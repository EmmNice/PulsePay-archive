import { Link, useLocation } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import {
  Home,
  Receipt,
  ArrowLeftRight,
  CreditCard,
  MoreHorizontal,
  Bell,
  ChevronLeft,
  ChevronRight,
  LogOut,
  UserCircle,
  ShieldCheck,
  Settings,
  HeadphonesIcon,
  PiggyBank,
  Smartphone,
  Wifi,
  Zap,
  Tv,
  Wallet,
  Info,
  AlertTriangle,
  CheckCircle2,
  AlertCircle,
  X,
} from "lucide-react";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { ThemeToggle } from "./ThemeToggle";
import { useTheme } from "@/hooks/use-theme";
import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { format } from "date-fns";
import { useToast } from "@/hooks/use-toast";

const BOTTOM_TABS = [
  { href: "/dashboard", label: "Home", icon: Home },
  { href: "/transactions", label: "History", icon: Receipt },
  { href: "/transfer", label: "Transfer", icon: ArrowLeftRight },
  { href: "/cards", label: "Cards", icon: CreditCard },
];

const MORE_ITEMS = [
  { href: "/airtime", label: "Airtime", icon: Smartphone, color: "bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400" },
  { href: "/data", label: "Data", icon: Wifi, color: "bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400" },
  { href: "/electricity", label: "Electricity", icon: Zap, color: "bg-yellow-100 dark:bg-yellow-900/30 text-yellow-600 dark:text-yellow-400" },
  { href: "/cable", label: "Cable TV", icon: Tv, color: "bg-purple-100 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400" },
  { href: "/vault", label: "Pulse Vault", icon: PiggyBank, color: "bg-teal-100 dark:bg-teal-900/30 text-teal-600 dark:text-teal-400" },
  { href: "/subscriptions", label: "Subscriptions", icon: CreditCard, color: "bg-pink-100 dark:bg-pink-900/30 text-pink-600 dark:text-pink-400" },
  { href: "/add-funds", label: "Fund Wallet", icon: Wallet, color: "bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400" },
  { href: "/support", label: "Support", icon: HeadphonesIcon, color: "bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400" },
];

const PAGE_TITLES: Record<string, string> = {
  "/transactions": "Transaction History",
  "/transfer": "Transfer Money",
  "/cards": "Virtual Cards",
  "/airtime": "Buy Airtime",
  "/data": "Buy Data",
  "/electricity": "Pay Electricity",
  "/cable": "Cable TV",
  "/vault": "Pulse Vault",
  "/subscriptions": "Subscriptions",
  "/add-funds": "Fund Wallet",
  "/support": "Support",
  "/profile": "My Profile",
  "/settings": "Settings",
  "/kyc": "KYC Verification",
};

const NOTIF_TYPE_STYLES: Record<string, { icon: any; bg: string; iconColor: string }> = {
  info:    { icon: Info,          bg: "bg-blue-50 dark:bg-blue-950/40",   iconColor: "text-blue-500" },
  success: { icon: CheckCircle2,  bg: "bg-green-50 dark:bg-green-950/40", iconColor: "text-green-500" },
  warning: { icon: AlertTriangle, bg: "bg-amber-50 dark:bg-amber-950/40", iconColor: "text-amber-500" },
  alert:   { icon: AlertCircle,   bg: "bg-red-50 dark:bg-red-950/40",     iconColor: "text-red-500" },
};

function ProfileMenuItem({
  icon: Icon,
  label,
  subtitle,
  onClick,
  danger,
}: {
  icon: React.ElementType;
  label: string;
  subtitle?: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-3 px-3 py-3 rounded-2xl hover:bg-muted transition-colors text-left ${danger ? "text-destructive" : ""}`}
    >
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${danger ? "bg-destructive/10" : "bg-primary/10"}`}>
        <Icon className={`w-5 h-5 ${danger ? "text-destructive" : "text-primary"}`} />
      </div>
      <div className="flex-1 min-w-0">
        <p className={`font-semibold text-sm ${danger ? "text-destructive" : "text-foreground"}`}>{label}</p>
        {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
      </div>
      {!danger && <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />}
    </button>
  );
}

function AvatarButton({ user, onClick }: { user: any; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="w-9 h-9 rounded-full overflow-hidden ring-2 ring-primary/20 hover:ring-primary/40 transition-all"
      data-testid="button-profile-avatar"
      aria-label="Open profile"
    >
      {user?.profileImageUrl ? (
        <img src={user.profileImageUrl} alt="Profile" className="w-full h-full object-cover" />
      ) : (
        <div className="w-full h-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm">
          {((user as any)?.firstName?.[0] || "U").toUpperCase()}
        </div>
      )}
    </button>
  );
}

const THEME_KEY = "pulsepay-ui-theme";

function resolveTheme(): "dark" | "light" {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === "dark") return "dark";
  if (saved === "light") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(next: "dark" | "light") {
  const root = window.document.documentElement;
  root.classList.remove("light", "dark");
  root.classList.add(next);
}

export function Layout({ children, title }: { children: React.ReactNode; title?: string }) {
  const { user, logout } = useAuth();
  const { theme } = useTheme();

  // activeTheme drives the class on this layout div AND keeps <html> in sync.
  // Initialised directly from localStorage so the very first render is correct.
  const [activeTheme, setActiveTheme] = useState<"dark" | "light">(resolveTheme);

  const [location, navigate] = useLocation();
  const [profileOpen, setProfileOpen] = useState(false);
  // Track previous in-app location so back button always returns within the app
  const prevLocation = useRef<string>("/");
  const prevPrevLocation = useRef<string>("/");

  // ── Guard 0: synchronous pre-paint stamp ────────────────────────────────────
  // useLayoutEffect fires synchronously BEFORE the browser paints anything.
  // This eliminates the white flash that happens when useEffect fires too late.
  // Runs whenever activeTheme changes (including the very first mount).
  useLayoutEffect(() => {
    applyTheme(activeTheme);
  }, [activeTheme]);

  // ── Guard 1: re-sync on every route transition ──────────────────────────────
  // Fires whenever location changes — reads localStorage directly so a route
  // switch can never "forget" the user's saved preference.
  useEffect(() => {
    const next = resolveTheme();
    setActiveTheme(next);
    applyTheme(next);
  }, [location]);

  // ── Guard 2: immediate response to ThemeProvider toggle ─────────────────────
  // Fires when the user hits the toggle (theme context value changes).
  useEffect(() => {
    const next = resolveTheme();
    setActiveTheme(next);
    applyTheme(next);
  }, [theme]);

  // ── Guard 3: cross-tab sync ──────────────────────────────────────────────────
  // Keeps all open tabs in sync when localStorage is written from another tab.
  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key !== THEME_KEY) return;
      const next = resolveTheme();
      setActiveTheme(next);
      applyTheme(next);
    };
    window.addEventListener("storage", handler);
    return () => window.removeEventListener("storage", handler);
  }, []);

  useEffect(() => {
    if (location !== prevLocation.current) {
      prevPrevLocation.current = prevLocation.current;
      prevLocation.current = location;
    }
  }, [location]);
  const [moreOpen, setMoreOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);

  const isHome = location === "/dashboard" || location === "/";
  const kycTier = (user as any)?.kycTier ?? 0;
  const TIER_META: Record<number, { label: string; hint: string; dot: string }> = {
    0: { label: "Unverified", hint: "Verify your BVN to unlock transfers", dot: "text-amber-300" },
    1: { label: "Tier 1 — BVN Verified", hint: "Verify your NIN to raise your limits", dot: "text-emerald-300" },
    2: { label: "Tier 2 — Full KYC", hint: "Add your address to reach Premium", dot: "text-sky-300" },
    3: { label: "Tier 3 — Premium", hint: "Maximum limits unlocked", dot: "text-violet-300" },
  };
  const tierMeta = TIER_META[kycTier] ?? TIER_META[0];
  const pageTitle = title || PAGE_TITLES[location] || "PulsePay";
  const moreActive = MORE_ITEMS.some((item) => location === item.href);

  const { toast } = useToast();
  const { data: notifs = [] } = useQuery<any[]>({
    queryKey: ["/api/notifications"],
    enabled: !!user,
    refetchInterval: 30000,
  });
  const unreadCount = notifs.filter((n: any) => !n.isRead).length;

  // ── Real-time in-app toast listener ─────────────────────────────────────────
  // Maps notification type → toast variant
  const notifVariantMap: Record<string, "default" | "success" | "warning" | "destructive"> = {
    info:    "default",
    success: "success",
    warning: "warning",
    alert:   "destructive",
  };
  // Track IDs already shown to avoid re-toasting on re-renders
  const seenNotifIds = useRef<Set<number>>(new Set());
  const isFirstLoad   = useRef(true);

  useEffect(() => {
    if (!notifs || notifs.length === 0) return;
    if (isFirstLoad.current) {
      // First paint: mark all existing notifications as seen — do not toast them
      notifs.forEach((n: any) => seenNotifIds.current.add(n.id));
      isFirstLoad.current = false;
      return;
    }
    // Subsequent polls: find new unread notifications not yet shown
    const fresh = notifs.filter((n: any) => !n.isRead && !seenNotifIds.current.has(n.id));
    fresh.forEach((n: any) => {
      seenNotifIds.current.add(n.id);
      toast({
        title:       n.title,
        description: n.body,
        variant:     notifVariantMap[n.type] ?? "default",
      });
    });
  }, [notifs]);

  const markAllMutation = useMutation({
    mutationFn: () => apiRequest("PATCH", "/api/notifications/read-all"),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/notifications"] }),
  });

  const deleteNotifMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/notifications/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/notifications"] }),
  });

  const deleteAllNotifMutation = useMutation({
    mutationFn: () => apiRequest("DELETE", "/api/notifications"),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/notifications"] }),
  });

  const openNotifications = () => {
    setNotifOpen(true);
    if (unreadCount > 0) {
      // Optimistic update — mark all as read in cache immediately so badge clears instantly
      queryClient.setQueryData<any[]>(["/api/notifications"], (old = []) =>
        old.map((n) => ({ ...n, isRead: true }))
      );
      // Persist to server in background
      markAllMutation.mutate();
    }
  };

  return (
    <div className={`${activeTheme} min-h-screen bg-background flex flex-col`}>
      {/* ── Top Header ── */}
      <header className="sticky top-0 z-40 bg-background/95 backdrop-blur-sm border-b border-border/40 h-14 flex items-center px-4">
        {isHome ? (
          /* Home: Avatar LEFT → greeting · AI chat + Bell RIGHT */
          <>
            {user && (
              <AvatarButton user={user} onClick={() => setProfileOpen(true)} />
            )}
            <div className="flex-1 pl-2.5">
              <p className="text-xs text-muted-foreground leading-none">
                {new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 17 ? "Good afternoon" : "Good evening"} 👋
              </p>
              <p className="font-bold text-sm text-foreground leading-tight truncate">
                {(user as any)?.firstName ? (user as any).firstName : "Welcome"}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <button
                className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-muted transition-colors"
                data-testid="button-ai-chat"
                aria-label="PulseAssist AI Chat"
                onClick={() => navigate("/support?chat=ai")}
              >
                <HeadphonesIcon className="w-5 h-5 text-muted-foreground" />
              </button>
              <button
                className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-muted transition-colors relative"
                data-testid="button-notifications"
                aria-label="Notifications"
                onClick={openNotifications}
              >
                <Bell className="w-5 h-5 text-muted-foreground" />
                {unreadCount > 0 && (
                  <span className="absolute top-1.5 right-1.5 w-4 h-4 bg-red-500 rounded-full text-white text-[9px] font-bold flex items-center justify-center leading-none" data-testid="notif-badge">
                    {unreadCount > 9 ? "9+" : unreadCount}
                  </span>
                )}
              </button>
            </div>
          </>
        ) : (
          /* Sub-pages: Back + title LEFT, Bell RIGHT */
          <>
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <button
                onClick={() => window.history.back()}
                className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-muted transition-colors -ml-1 shrink-0"
                data-testid="button-back"
                aria-label="Go back"
              >
                <ChevronLeft className="w-5 h-5" />
              </button>
              <h1 className="font-bold text-base text-foreground truncate">{pageTitle}</h1>
            </div>
            <button
              className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-muted transition-colors relative"
              data-testid="button-notifications"
              aria-label="Notifications"
              onClick={openNotifications}
            >
              <Bell className="w-5 h-5 text-muted-foreground" />
              {unreadCount > 0 && (
                <span className="absolute top-1.5 right-1.5 w-4 h-4 bg-red-500 rounded-full text-white text-[9px] font-bold flex items-center justify-center leading-none">
                  {unreadCount > 9 ? "9+" : unreadCount}
                </span>
              )}
            </button>
          </>
        )}
      </header>

      {/* ── Page Content ── */}
      <main className="flex-1 p-4 pb-24">
        {children}
      </main>

      {/* ── Bottom Navigation ── */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 bg-card/95 backdrop-blur-md border-t border-border/50 px-1 h-16 safe-area-pb">
        <div className="h-full max-w-lg mx-auto flex items-center justify-around">
          {BOTTOM_TABS.map((tab) => {
            const isActive =
              location === tab.href ||
              (tab.href === "/dashboard" && location === "/");
            return (
              <Link key={tab.href} href={tab.href}>
                <button
                  className={`relative flex flex-col items-center gap-0.5 px-5 py-1.5 rounded-xl transition-all ${
                    isActive ? "text-primary" : "text-muted-foreground hover:text-foreground"
                  }`}
                  data-testid={`nav-tab-${tab.label.toLowerCase()}`}
                >
                  {isActive && (
                    <span className="absolute -top-px left-1/2 -translate-x-1/2 w-6 h-0.5 bg-primary rounded-b-full" />
                  )}
                  <tab.icon className={`w-5 h-5 transition-transform ${isActive ? "scale-110" : ""}`} />
                  <span className="text-[10px] font-semibold">{tab.label}</span>
                </button>
              </Link>
            );
          })}

          {/* More */}
          <button
            onClick={() => setMoreOpen(true)}
            className={`relative flex flex-col items-center gap-0.5 px-5 py-1.5 rounded-xl transition-all ${
              moreActive ? "text-primary" : "text-muted-foreground hover:text-foreground"
            }`}
            data-testid="nav-tab-more"
          >
            {moreActive && (
              <span className="absolute -top-px left-1/2 -translate-x-1/2 w-6 h-0.5 bg-primary rounded-b-full" />
            )}
            <MoreHorizontal className="w-5 h-5" />
            <span className="text-[10px] font-semibold">More</span>
          </button>
        </div>
      </nav>

      {/* ── Profile Sheet ── */}
      <Sheet open={profileOpen} onOpenChange={setProfileOpen}>
        <SheetContent side="bottom" className="rounded-t-3xl pb-8 px-5 border-t border-border/50 max-h-[90vh] overflow-y-auto" aria-describedby={undefined}>
          <SheetTitle className="sr-only">Profile Menu</SheetTitle>
          <div className="mx-auto w-12 h-1.5 bg-muted rounded-full mb-6 mt-1" />

          {/* Premium identity header */}
          <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-slate-900 via-slate-800 to-primary/80 p-5 mb-5 shadow-lg">
            <div className="absolute -right-8 -top-8 w-32 h-32 rounded-full bg-white/5" />
            <div className="absolute -right-2 top-10 w-20 h-20 rounded-full bg-white/5" />
            <div className="relative flex items-center gap-4">
              <div className="w-16 h-16 rounded-2xl overflow-hidden ring-2 ring-white/25 shrink-0 shadow-md">
                {user?.profileImageUrl ? (
                  <img src={user.profileImageUrl} alt="Profile" className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full bg-gradient-to-br from-white/25 to-white/5 flex items-center justify-center text-white font-bold text-2xl">
                    {((user as any)?.firstName?.[0] || "U").toUpperCase()}
                  </div>
                )}
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="font-bold text-lg text-white truncate">
                  {(user as any)?.firstName
                    ? `${(user as any).firstName} ${(user as any).lastName || ""}`.trim()
                    : "User"}
                </h3>
                <div className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/15 backdrop-blur-sm border border-white/20">
                  <ShieldCheck className={`w-3.5 h-3.5 ${tierMeta.dot}`} />
                  <span className="text-[11px] font-semibold text-white">{tierMeta.label}</span>
                </div>
              </div>
            </div>
            {/* Tier progress */}
            <div className="relative mt-4 flex items-center gap-1.5">
              {[1, 2, 3].map((t) => (
                <div
                  key={t}
                  className={`h-1.5 flex-1 rounded-full transition-colors ${kycTier >= t ? "bg-white" : "bg-white/20"}`}
                />
              ))}
            </div>
            <p className="relative mt-2 text-[11px] text-white/70">{tierMeta.hint}</p>
          </div>

          {/* Menu items */}
          <div className="space-y-0.5">
            <ProfileMenuItem
              icon={UserCircle}
              label="My Profile"
              onClick={() => { setProfileOpen(false); navigate("/profile"); }}
            />
            <ProfileMenuItem
              icon={ShieldCheck}
              label="KYC Verification"
              subtitle={tierMeta.hint}
              onClick={() => { setProfileOpen(false); navigate("/kyc"); }}
            />
          </div>

          {/* Theme + Sign out */}
          <div className="mt-5 pt-4 border-t border-border/50 flex items-center justify-between">
            <ThemeToggle />
            <button
              onClick={() => { setProfileOpen(false); logout(); }}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-destructive hover:bg-destructive/10 font-semibold text-sm transition-colors"
              data-testid="button-logout"
            >
              <LogOut className="w-4 h-4" />
              Sign Out
            </button>
          </div>
        </SheetContent>
      </Sheet>

      {/* ── More Sheet ── */}
      <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
        <SheetContent side="bottom" className="rounded-t-3xl pb-8 px-5 border-t border-border/50" aria-describedby={undefined}>
          <SheetTitle className="sr-only">More Services</SheetTitle>
          <div className="mx-auto w-12 h-1.5 bg-muted rounded-full mb-5 mt-1" />
          <h2 className="text-base font-bold text-foreground mb-4">More Services</h2>
          <div className="grid grid-cols-4 gap-3">
            {MORE_ITEMS.map((item) => (
              <Link key={item.href} href={item.href}>
                <button
                  onClick={() => setMoreOpen(false)}
                  className="flex flex-col items-center gap-2 p-3 rounded-2xl hover:bg-muted transition-colors w-full"
                  data-testid={`more-${item.label.toLowerCase().replace(/\s/g, "-")}`}
                >
                  <div className={`w-11 h-11 rounded-xl ${item.color} flex items-center justify-center`}>
                    <item.icon className="w-5 h-5" />
                  </div>
                  <span className="text-[10px] font-semibold text-foreground text-center leading-tight">{item.label}</span>
                </button>
              </Link>
            ))}
          </div>

        </SheetContent>
      </Sheet>

      {/* ── Notifications Sheet ── */}
      <Sheet open={notifOpen} onOpenChange={setNotifOpen}>
        <SheetContent side="bottom" className="rounded-t-3xl pb-8 px-0 border-t border-border/50 max-h-[88vh] flex flex-col" aria-describedby={undefined}>
          <SheetTitle className="sr-only">Notifications</SheetTitle>
          <div className="mx-auto w-12 h-1.5 bg-muted rounded-full mb-3 mt-1 shrink-0" />

          {/* Header */}
          <div className="flex items-center justify-between px-5 mb-1 shrink-0">
            <div>
              <h2 className="text-lg font-bold text-foreground">Notifications</h2>
              {unreadCount > 0 && (
                <p className="text-xs text-muted-foreground mt-0.5">{unreadCount} unread</p>
              )}
            </div>
          </div>

          {/* List */}
          <div className="flex-1 overflow-y-auto px-4 pt-2">
            {notifs.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-16 text-center">
                <div className="w-16 h-16 rounded-3xl bg-muted flex items-center justify-center mb-4">
                  <Bell className="w-7 h-7 text-muted-foreground" />
                </div>
                <p className="font-semibold text-foreground">You're all caught up</p>
                <p className="text-sm text-muted-foreground mt-1">No notifications yet</p>
              </div>
            ) : (() => {
              // Group notifications by category
              const groups: Record<string, any[]> = {};
              notifs.forEach((n: any) => {
                const type = n.type || "info";
                const group =
                  ["credit", "debit", "transfer", "topup", "card_funding"].includes(type) ? "Transactions" :
                  ["airtime", "data", "electricity", "cable", "bill"].includes(type) ? "Services" :
                  ["security", "pin", "kyc", "login"].includes(type) ? "Security & Account" :
                  "General";
                if (!groups[group]) groups[group] = [];
                groups[group].push(n);
              });
              const groupOrder = ["Transactions", "Services", "Security & Account", "General"];
              return groupOrder.filter(g => groups[g]?.length > 0).map(groupName => (
                <div key={groupName} className="mb-5">
                  <p className="text-[11px] font-bold text-muted-foreground uppercase tracking-widest mb-2 px-1">{groupName}</p>
                  <div className="space-y-1">
                    {groups[groupName].map((n: any) => {
                      const style = NOTIF_TYPE_STYLES[n.type] ?? NOTIF_TYPE_STYLES.info;
                      const Icon = style.icon;
                      const isUnread = !n.isRead;
                      return (
                        <div
                          key={n.id}
                          data-testid={`notif-item-${n.id}`}
                          className={`flex items-start gap-3 px-3.5 py-3.5 rounded-2xl border group transition-colors ${isUnread ? "bg-primary/5 border-primary/20" : "bg-muted/20 border-border/30"}`}
                        >
                          <div className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${style.bg}`}>
                            <Icon className={`w-5 h-5 ${style.iconColor}`} />
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-start justify-between gap-2">
                              <p className={`text-sm font-semibold leading-snug ${isUnread ? "text-foreground" : "text-foreground/80"}`}>{n.title}</p>
                              {isUnread && <span className="w-2 h-2 rounded-full bg-primary shrink-0 mt-1" />}
                            </div>
                            <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{n.body}</p>
                            <p className="text-[10px] text-muted-foreground/50 mt-1.5">
                              {format(new Date(n.createdAt), "MMM d, h:mm a")}
                            </p>
                          </div>
                          <button
                            onClick={(e) => { e.stopPropagation(); deleteNotifMutation.mutate(n.id); }}
                            className="shrink-0 p-1.5 rounded-xl opacity-0 group-hover:opacity-100 hover:bg-destructive/10 hover:text-destructive text-muted-foreground transition-all mt-0.5"
                            title="Dismiss"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ));
            })()}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
