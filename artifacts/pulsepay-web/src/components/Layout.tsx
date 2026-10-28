import { Link, useLocation } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { standardAvatarUrl } from "@/lib/avatar";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { prefersDarkScheme, readLocal } from "@/lib/safeStorage";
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
import { Headset } from "lucide-react";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useTheme } from "@/hooks/use-theme";
import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import { ACCOUNT_PATH, PRIMARY_TABS, activeTabFor, pageTitleFor } from "@/lib/navigation";
import { initials } from "@/lib/format";

const NOTIF_TYPE_STYLES: Record<string, { icon: any; bg: string; iconColor: string }> = {
  info:    { icon: Info,          bg: "bg-info-surface",        iconColor: "text-info" },
  success: { icon: CheckCircle2,  bg: "bg-success-surface",     iconColor: "text-success" },
  warning: { icon: AlertTriangle, bg: "bg-warning-surface",     iconColor: "text-warning" },
  alert:   { icon: AlertCircle,   bg: "bg-destructive-surface", iconColor: "text-destructive" },
};

function AvatarButton({ user, onClick }: { user: any; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="h-9 w-9 shrink-0 overflow-hidden rounded-full border border-border transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      data-testid="button-profile-avatar"
      aria-label="Your account"
    >
      {user?.profileImageUrl ? (
        <img src={standardAvatarUrl(user.profileImageUrl)} alt="" className="h-full w-full object-cover" />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-primary-surface text-caption font-bold text-accent-foreground">
          {initials(
            [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.username,
            1,
          )}
        </div>
      )}
    </button>
  );
}

const THEME_KEY = "pulsepay-ui-theme";

/**
 * The theme to render with, from storage or the OS preference.
 *
 * ## Why this reads through safeStorage
 *
 * It used to call `localStorage.getItem` and `window.matchMedia` directly, and it is called
 * from a `useState` initialiser — so it runs during the render of `Layout`, the component
 * that wraps every signed-in screen.
 *
 * Both of those calls throw in ordinary situations: Safari in a private window, Safari with
 * Lockdown Mode, any browser configured to block site data, and embedded webviews with DOM
 * storage disabled all raise `SecurityError` on the *access*, not on the read. A throw here
 * is not a lost colour preference — it is a throw during the shell's render, which means the
 * error boundary and a dead screen on every route, for every affected customer, with nothing
 * they can click to get past it.
 *
 * A display preference is worth nothing next to the app rendering at all, so an unavailable
 * store degrades to the OS preference, and an unavailable `matchMedia` degrades to light.
 */
function resolveTheme(): "dark" | "light" {
  const saved = readLocal(THEME_KEY);
  if (saved === "dark") return "dark";
  if (saved === "light") return "light";
  return prefersDarkScheme() ? "dark" : "light";
}

function applyTheme(next: "dark" | "light") {
  const root = window.document.documentElement;
  root.classList.remove("light", "dark");
  root.classList.add(next);
}

export function Layout({
  children,
  title,
  onBack,
  hideBack = false,
  fill = false,
  ownHeader = false,
}: {
  children: React.ReactNode;
  title?: string;
  /**
   * What the header's back arrow should do, when browser history is the wrong
   * answer.
   *
   * Some screens navigate WITHIN themselves using component state rather than the
   * router — the Cards page opens a card's detail view that way. On those,
   * `window.history.back()` leaves the page entirely instead of returning to the
   * previous view, so a second, in-page back button was added beside the header
   * one. The result was two back affordances a step apart doing two different
   * things, which is exactly as confusing as it sounds.
   *
   * Passing `onBack` lets the screen keep one back button that does the right
   * thing at each depth.
   */
  onBack?: () => void;
  /**
   * Render no back control at all.
   *
   * Distinct from omitting `onBack`, which does NOT hide the arrow — it falls back
   * to `window.history.back()`. A few screens are deliberate dead ends until the
   * customer finishes something: the forced PIN setup is the one this was added
   * for, where leaving without a PIN is the outcome the screen exists to prevent.
   * Those screens used to draw their own conditional arrow, which is how they ended
   * up with two; now they say so here instead.
   */
  hideBack?: boolean;
  /**
   * Let the page own its own scrolling instead of scrolling with the document.
   *
   * The default shell is a document-height column: the header is `sticky`, the nav
   * is `fixed`, and everything between scrolls as one page. That is right for a
   * list of transactions and wrong for a chat, where the composer and the summary
   * must stay put while only the message list moves. `sticky` cannot deliver that
   * — it still travels once its container scrolls past.
   *
   * With `fill`, the shell is pinned to the viewport (`100dvh`, which accounts for
   * mobile browser chrome and the keyboard where `100vh` does not) and the content
   * area becomes a non-scrolling flex box. The page then decides which of its own
   * regions scrolls.
   */
  fill?: boolean;
  /**
   * Let the page render the top bar itself instead of the shell's.
   *
   * The shell bar is back + page title + notifications, which is right for a screen
   * whose identity IS its title. It is wrong for Fin: that screen needs an avatar, a
   * name, a subtitle and a history action in the same bar, and stacking its own header
   * beneath the shell's produced two bars, the word "Fin" twice, and 199px of fixed
   * furniture above the first message — 35% of a 568px-tall phone before any
   * conversation appeared.
   *
   * The page taking the bar over must therefore carry the back affordance itself; the
   * shell no longer provides one.
   */
  ownHeader?: boolean;
}) {
  // Layout renders no sign-out control — that lives in Services. `logout` used
  // to be destructured here and never used.
  const { user } = useAuth();
  const { theme } = useTheme();

  // activeTheme drives the class on this layout div AND keeps <html> in sync.
  // Initialised directly from localStorage so the very first render is correct.
  const [activeTheme, setActiveTheme] = useState<"dark" | "light">(resolveTheme);

  const [location, navigate] = useLocation();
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
  const [notifOpen, setNotifOpen] = useState(false);

  const isHome = location === "/dashboard" || location === "/";
  const pageTitle = title || pageTitleFor(location);
  const activeTab = activeTabFor(location);

  const { toast } = useToast();
  /*
   * The dropdown list, and the source for the new-notification toasts below.
   *
   * `?limit=15` — this fetched fifty full rows, including every notification BODY, and
   * re-fetched on a 30-second interval for the entire session on EVERY authenticated page,
   * because `Layout` wraps all of them. That made it the steadiest background drain in the
   * product. The dropdown renders a handful and the toast listener only cares about items
   * that have just arrived, so the other thirty-five rows were downloaded to be ignored.
   *
   * 60 s rather than 30 s: a notification is not time-critical, and anything genuinely
   * urgent arrives by push.
   */
  const { data: notifs = [] } = useQuery<any[]>({
    queryKey: ["/api/notifications", { limit: 15 }],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/notifications?limit=15");
      return res.json();
    },
    /*
     * Force an array, whatever the endpoint actually returned.
     *
     * The `= []` default only applies while `data` is undefined. Once a response arrives,
     * `data` is whatever the body parsed to — and this code then calls `.length`, `.forEach`
     * and `.filter` on it in four places. A body that is an object rather than an array
     * (an error envelope served with a 200, a future response wrapped as `{ items: [...] }`,
     * anything a proxy or captive portal injects) therefore throws `TypeError` inside
     * `Layout` — the shell that wraps every signed-in screen — so a malformed notifications
     * response takes down the whole app rather than emptying one dropdown.
     *
     * Normalising in `select` rather than at each use site means the type and the runtime
     * value agree from here on, so no later reader has to remember this.
     */
    select: (data) => (Array.isArray(data) ? data : []),
    enabled: !!user,
    refetchInterval: 60000,
    staleTime: 30000,
  });

  /*
   * The badge number comes from the server, not from counting the list.
   *
   * Counting the fetched page was also WRONG once a customer had more unread items than
   * the page held — it silently capped the badge at the page size. A `COUNT(*)` against
   * the `(user_id, created_at DESC)` index is both cheaper and correct.
   */
  const { data: unreadData } = useQuery<{ count: number }>({
    queryKey: ["/api/notifications/unread-count"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/notifications/unread-count");
      return res.json();
    },
    enabled: !!user,
    refetchInterval: 60000,
    staleTime: 30000,
  });
  const unreadCount = unreadData?.count ?? 0;

  /*
   * Show a toast handed over from before a full page load.
   *
   * Sign-in replaces the document rather than navigating within it, because that is the
   * only reliable way to guarantee the previous customer's cached data cannot be rendered
   * to the next one (see the note in `Login.tsx`). The cost is that a toast queued just
   * before the navigation is discarded with the old JS heap — and one of those messages
   * carries a regulatory limit the customer needs to know about.
   *
   * Read once and removed, so it cannot re-appear on the next navigation.
   */
  useEffect(() => {
    let pending: { title?: string; description?: string } | null = null;
    try {
      const raw = sessionStorage.getItem("pulsepay_pending_toast");
      if (raw) {
        pending = JSON.parse(raw);
        sessionStorage.removeItem("pulsepay_pending_toast");
      }
    } catch (_) {
      /* Unparseable or storage unavailable — nothing to show, and nothing to clean up. */
    }
    if (pending?.title) toast({ title: pending.title, description: pending.description });
  }, []);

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

  /*
   * Refresh the dropdown list AND this badge.
   *
   * Every mutation below invalidated only `["/api/notifications"]`. That prefix-matches the
   * dropdown's `["/api/notifications", { limit: 15 }]`, so the LIST refreshed — but it does not
   * match `["/api/notifications/unread-count"]`, which is what the badge three lines above
   * actually reads. The number in the corner therefore survived every action in the app until
   * its own 60-second poll replaced it.
   */
  const refreshNotifications = () => {
    void queryClient.invalidateQueries({ queryKey: ["/api/notifications"] });
    void queryClient.invalidateQueries({ queryKey: ["/api/notifications/unread-count"] });
  };

  const markAllMutation = useMutation({
    mutationFn: () => apiRequest("PATCH", "/api/notifications/read-all"),
    onSuccess: refreshNotifications,
  });

  const deleteNotifMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/notifications/${id}`),
    onSuccess: refreshNotifications,
  });

  const deleteAllNotifMutation = useMutation({
    mutationFn: () => apiRequest("DELETE", "/api/notifications"),
    onSuccess: refreshNotifications,
  });

  const openNotifications = () => {
    setNotifOpen(true);
    if (unreadCount > 0) {
      /*
       * Clear the badge optimistically.
       *
       * This used to write `setQueryData(["/api/notifications"], …)` and claim in a comment
       * that it made "the badge clear instantly". It did neither. `setQueryData` is an
       * EXACT-key write, so it created a separate unused cache entry rather than updating the
       * dropdown's `["/api/notifications", { limit: 15 }]`; and the badge does not read that
       * key at all. So the one thing the comment promised was the one thing it could not do.
       *
       * Writing the count directly is what actually clears it, and `refreshNotifications` in
       * the mutation then lets the server's figure settle it.
       */
      queryClient.setQueryData<{ count: number }>(["/api/notifications/unread-count"], { count: 0 });
      queryClient.setQueryData<any[]>(["/api/notifications", { limit: 15 }], (old = []) =>
        old.map((n) => ({ ...n, isRead: true }))
      );
      // Persist to the server in the background.
      markAllMutation.mutate();
    }
  };

  return (
    <div
      className={`${activeTheme} bg-background flex flex-col ${
        fill
          // Pinned to the viewport so nothing between the header and the nav can
          // scroll the document. `min-h-0` lets the flex child shrink, which is
          // what allows an inner region to be the scroller.
          ? "h-[100dvh] overflow-hidden"
          : "min-h-screen"
      }`}
    >
      {/* ── Top Header ── */}
      {!ownHeader && (
      <header className="sticky top-0 z-40 flex h-14 items-center border-b border-border bg-background px-4">
        {isHome ? (
          /* Home: Avatar LEFT → greeting · AI chat + Bell RIGHT */
          <>
            {user && (
              <AvatarButton user={user} onClick={() => navigate(ACCOUNT_PATH)} />
            )}
            <div className="flex-1 pl-2.5">
              <p className="text-xs text-muted-foreground leading-none">
                {new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 17 ? "Good afternoon" : "Good evening"}
              </p>
              <p className="font-bold text-sm text-foreground leading-tight truncate">
                {(user as any)?.firstName ? (user as any).firstName : "Welcome"}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <button
                className="flex h-tap w-tap items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="button-support"
                aria-label="PulsePay Support"
                onClick={() => navigate("/support")}
              >
                <Headset size={20} className="text-muted-foreground" />
              </button>
              <button
                className="relative flex h-tap w-tap items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="button-notifications"
                aria-label="Notifications"
                onClick={openNotifications}
              >
                <Bell className="w-5 h-5 text-muted-foreground" />
                {unreadCount > 0 && (
                  <span className="absolute top-1.5 right-1.5 h-4 w-4 rounded-full bg-destructive text-micro font-bold text-destructive-foreground flex items-center justify-center leading-none" data-testid="notif-badge">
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
              {!hideBack && (
                <button
                  onClick={() => (onBack ? onBack() : window.history.back())}
                  className="-ml-1 flex h-tap w-tap shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="button-back"
                  aria-label="Go back"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}
              <h1 className="truncate text-subheading text-foreground">{pageTitle}</h1>
            </div>
            <button
              className="relative flex h-tap w-tap items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="button-notifications"
              aria-label="Notifications"
              onClick={openNotifications}
            >
              <Bell className="w-5 h-5 text-muted-foreground" />
              {unreadCount > 0 && (
                <span className="absolute top-1.5 right-1.5 h-4 w-4 rounded-full bg-destructive text-micro font-bold text-destructive-foreground flex items-center justify-center leading-none">
                  {unreadCount > 9 ? "9+" : unreadCount}
                </span>
              )}
            </button>
          </>
        )}
      </header>
      )}

      {/* ── Page Content ── */}
      {/*
        * `fill` pages get no padding and no bottom inset: they lay out their own
        * regions and are responsible for clearing the fixed nav themselves, because
        * only they know which part should sit above it.
        */}
      <main className={fill ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "flex-1 p-4 pb-24"}>
        {children}
      </main>

      {/* ── Bottom Navigation ──
          Five primary destinations. Every deeper page maps back to the tab that
          owns it via activeTabFor(), so the bar always shows where you are. */}
      <nav
        className="fixed bottom-0 left-0 right-0 z-40 h-16 border-t border-border bg-card px-1 safe-area-pb"
        aria-label="Primary"
      >
        <div className="h-full max-w-lg mx-auto flex items-center justify-around">
          {PRIMARY_TABS.map((tab) => {
            const isActive = activeTab === tab.href;
            return (
              <Link key={tab.href} href={tab.href}>
                <button
                  aria-current={isActive ? "page" : undefined}
                  aria-label={tab.label}
                  className={`relative flex min-h-tap min-w-tap flex-col items-center justify-center gap-0.5 rounded-md px-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                    isActive ? "text-primary" : "text-muted-foreground hover:text-foreground"
                  }`}
                  data-testid={`nav-tab-${tab.label.toLowerCase()}`}
                >
                  {isActive && (
                    <span
                      className="absolute -top-px left-1/2 h-0.5 w-6 -translate-x-1/2 rounded-b-full bg-primary"
                      aria-hidden="true"
                    />
                  )}
                  {/*
                    A tab may supply a distinct selected mark. Only Fin does: it is a brand
                    logo rather than a stroke glyph, and a logo's selected state is the
                    solid version of itself, not the same outline in a different colour.
                  */}
                  {(() => {
                    const Icon = isActive && tab.activeIcon ? tab.activeIcon : tab.icon;
                    return <Icon className="h-5 w-5" aria-hidden="true" />;
                  })()}
                  <span className="text-micro">{tab.label}</span>
                </button>
              </Link>
            );
          })}
        </div>
      </nav>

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
                  <p className="text-caption font-bold text-muted-foreground uppercase tracking-widest mb-2 px-1">{groupName}</p>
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
                            <p className="text-micro text-muted-foreground/50 mt-1.5">
                              {formatDate(n.createdAt, "MMM d, h:mm a")}
                            </p>
                          </div>
                          <button
                            onClick={(e) => { e.stopPropagation(); deleteNotifMutation.mutate(n.id); }}
                            className="shrink-0 p-1.5 rounded-xl opacity-0 group-hover:opacity-100 hover:bg-destructive/10 hover:text-destructive text-muted-foreground transition-all mt-0.5"
                            aria-label="Dismiss notification"
                          >
                            <X className="w-3.5 h-3.5" aria-hidden="true" />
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
