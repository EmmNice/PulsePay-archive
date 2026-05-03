import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { useState, useEffect, useRef } from "react";
import { Link } from "wouter";
import { format } from "date-fns";
import {
  Users, ArrowLeftRight, HeadphonesIcon, TrendingUp,
  Smartphone, Wifi, Zap, Tv, CreditCard, Receipt,
  ArrowDownLeft, LayoutDashboard, Search, LogOut,
  ShieldCheck, Shield, Crown,
  AlertCircle, UserCheck, UserX, X,
  CheckCircle2, RotateCcw, Clock, ChevronDown, ChevronUp,
  MessageCircle, Send, Circle, ChevronRight, ChevronLeft, Wallet,
  PlusCircle, MinusCircle, Phone, Mail, CalendarDays,
  Ban, Undo2, CornerUpLeft, RefreshCw,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/use-auth";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { useChat, type ChatMessage, type ChatRoom } from "@/hooks/use-chat";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

type AdminTab = "overview" | "users" | "transactions" | "support" | "chat";
type SupportFilter = "all" | "open" | "resolved";

const SUPER_ADMIN_ID = "52560845";

function StatCard({ icon: Icon, label, value, color, sub }: { icon: any; label: string; value: string | number; color: string; sub?: string }) {
  return (
    <div className="bg-card border border-border/60 rounded-2xl p-4">
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center mb-3 ${color}`}>
        <Icon className="w-5 h-5 text-white" />
      </div>
      <div className="text-lg font-bold text-foreground leading-tight break-all">{value}</div>
      <div className="text-xs text-muted-foreground mt-0.5">{label}</div>
      {sub && <div className="text-xs text-primary font-semibold mt-0.5">{sub}</div>}
    </div>
  );
}

function getTxIcon(type: string) {
  if (type === "airtime") return Smartphone;
  if (type === "data") return Wifi;
  if (type === "electricity") return Zap;
  if (type === "cable") return Tv;
  if (type === "subscription") return CreditCard;
  if (type === "topup" || type === "credit") return ArrowDownLeft;
  if (type === "debit") return MinusCircle;
  return Receipt;
}

function getTxColor(type: string) {
  if (type === "airtime") return "bg-orange-100 text-orange-600 dark:bg-orange-900/20 dark:text-orange-400";
  if (type === "data") return "bg-blue-100 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400";
  if (type === "electricity") return "bg-yellow-100 text-yellow-600 dark:bg-yellow-900/20 dark:text-yellow-400";
  if (type === "cable") return "bg-purple-100 text-purple-600 dark:bg-purple-900/20 dark:text-purple-400";
  if (type === "subscription") return "bg-pink-100 text-pink-600 dark:bg-pink-900/20 dark:text-pink-400";
  if (type === "topup" || type === "credit") return "bg-green-100 text-green-600 dark:bg-green-900/20 dark:text-green-400";
  if (type === "debit") return "bg-red-100 text-red-600 dark:bg-red-900/20 dark:text-red-400";
  return "bg-muted text-muted-foreground";
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    completed: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
    pending: "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400",
    failed: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  };
  return (
    <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold uppercase tracking-wide ${map[status] || "bg-muted text-muted-foreground"}`}>
      {status}
    </span>
  );
}

export default function Admin() {
  const { user, logout } = useAuth();
  const { toast } = useToast();
  const [tab, setTab] = useState<AdminTab>("overview");
  const [search, setSearch] = useState("");
  const [supportFilter, setSupportFilter] = useState<SupportFilter>("all");
  const [expandedMsg, setExpandedMsg] = useState<number | null>(null);
  const [selectedUserForAdmin, setSelectedUserForAdmin] = useState<any | null>(null);
  const [showAdminConfirm, setShowAdminConfirm] = useState(false);
  const [adminAction, setAdminAction] = useState<"grant" | "revoke">("grant");
  const isSuperAdmin = user?.id === SUPER_ADMIN_ID;

  // ── In-admin navigation depth tracker ─────────────────────────
  const [historyDepth, setHistoryDepth] = useState(0);

  const { data: stats, isLoading: statsLoading } = useQuery<{
    totalUsers: number; totalTransactions: number; totalVolume: string; totalSupportMessages: number;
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

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: number; status: "open" | "resolved" }) =>
      apiRequest("PATCH", `/api/admin/support/${id}/status`, { status }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/support"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/stats"] });
      toast({ title: "Updated", description: "Ticket status updated." });
    },
    onError: () => toast({ title: "Error", description: "Could not update status.", variant: "destructive" }),
  });

  const roleMutation = useMutation({
    mutationFn: ({ userId, makeAdmin }: { userId: string; makeAdmin: boolean }) =>
      apiRequest("PATCH", `/api/admin/users/${userId}/role`, { isAdmin: makeAdmin }),
    onSuccess: (_, { makeAdmin }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: makeAdmin ? "Admin access granted" : "Admin access revoked", description: "User role updated successfully." });
    },
    onError: () => toast({ title: "Error", description: "Could not update role.", variant: "destructive" }),
  });

  // ── User Detail Panel ─────────────────────────────────────────
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [balanceAmount, setBalanceAmount] = useState("");
  const [balanceNote, setBalanceNote] = useState("");
  const [balanceMode, setBalanceMode] = useState<"credit" | "debit">("credit");

  const { data: userDetail, isLoading: userDetailLoading, refetch: refetchUserDetail } = useQuery<{
    user: any; wallet: any; transactions: any[]; chatRoom: any;
  }>({
    queryKey: ["/api/admin/users", selectedUserId, "details"],
    queryFn: async () => {
      const r = await fetch(`/api/admin/users/${selectedUserId}/details`, { credentials: "include" });
      if (!r.ok) throw new Error(`Failed to load user details (${r.status})`);
      return r.json();
    },
    enabled: !!selectedUserId,
  });

  const balanceMutation = useMutation({
    mutationFn: ({ userId, amount, note }: { userId: string; amount: number; note: string }) =>
      apiRequest("PATCH", `/api/admin/users/${userId}/balance`, { amount, note }),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transactions"] });
      setBalanceAmount("");
      setBalanceNote("");
      toast({ title: "Balance updated", description: "Wallet balance adjusted successfully." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to adjust balance.", variant: "destructive" }),
  });

  const txStatusMutation = useMutation({
    mutationFn: ({ txId, status }: { txId: number; status: string }) =>
      apiRequest("PATCH", `/api/admin/transactions/${txId}/status`, { status }),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transactions"] });
      toast({ title: "Transaction updated", description: "Status changed successfully." });
    },
    onError: () => toast({ title: "Error", description: "Failed to update transaction.", variant: "destructive" }),
  });

  const openUserChat = (chatRoom: any) => {
    if (!chatRoom) return;
    navigateToTab("chat");
    // Find and open this room once chat tab loads
    setTimeout(() => {
      const room = chatRoomsList.find(r => r.id === chatRoom.id);
      if (room) openRoom(room);
    }, 300);
  };

  const [suspendReason, setSuspendReason] = useState("");

  const suspendMutation = useMutation({
    mutationFn: ({ userId, suspend, reason }: { userId: string; suspend: boolean; reason?: string }) =>
      apiRequest("PATCH", `/api/admin/users/${userId}/suspend`, { suspend, reason }),
    onSuccess: (_, { suspend }) => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setSuspendReason("");
      toast({ title: suspend ? "Account suspended" : "Account reinstated", description: suspend ? "User has been suspended." : "User can now log in again." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to update suspension.", variant: "destructive" }),
  });

  const refundMutation = useMutation({
    mutationFn: (txId: number) => apiRequest("POST", `/api/admin/transactions/${txId}/refund`, {}),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "Refund processed", description: "The amount has been credited back to the user's wallet." });
    },
    onError: (e: any) => toast({ title: "Refund failed", description: e.message || "Could not process refund.", variant: "destructive" }),
  });

  const handleBalanceSubmit = () => {
    if (!selectedUserId || !balanceAmount) return;
    const amt = parseFloat(balanceAmount);
    if (isNaN(amt) || amt <= 0) return;
    balanceMutation.mutate({
      userId: selectedUserId,
      amount: balanceMode === "credit" ? amt : -amt,
      note: balanceNote.trim() || (balanceMode === "credit" ? "Admin credit" : "Admin debit"),
    });
  };

  // ── Admin Live Chat state ────────────────────────────────────
  const adminUserId = user?.id || "";
  const adminName = [user?.firstName, user?.lastName].filter(Boolean).join(" ") || "Admin";
  const { connected: chatConnected, joinRoom: chatJoinRoom, sendMessage: chatSendMsg, sendTyping: chatSendTyping, addHandler: chatAddHandler, getRooms } = useChat(adminUserId, adminName, true);

  const [chatRoomsList, setChatRoomsList] = useState<ChatRoom[]>([]);
  const [selectedRoom, setSelectedRoom] = useState<ChatRoom | null>(null);
  const selectedRoomRef = useRef<ChatRoom | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [userTyping, setUserTyping] = useState(false);
  const [totalUnread, setTotalUnread] = useState(0);
  const [showMobileChat, setShowMobileChat] = useState(false);
  const chatBottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── In-admin navigation (history stack) ──────────────────────────
  // Seed the browser history so popstate can restore the overview entry
  useEffect(() => {
    window.history.replaceState({ adminNav: true, tab: "overview", userId: null, mobileChat: false }, "");
  }, []);

  // Handle browser / device back button — navigate within admin instead of leaving
  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      if (e.state?.adminNav) {
        setTab(e.state.tab ?? "overview");
        setSelectedUserId(e.state.userId ?? null);
        setShowMobileChat(e.state.mobileChat ?? false);
        setHistoryDepth(d => Math.max(0, d - 1));
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  // Navigate to a top-level tab, resetting sub-views
  const navigateToTab = (newTab: AdminTab) => {
    window.history.pushState({ adminNav: true, tab: newTab, userId: null, mobileChat: false }, "");
    setHistoryDepth(d => d + 1);
    setTab(newTab);
    setSelectedUserId(null);
    setShowMobileChat(false);
    setSearch("");
  };

  // Open a user detail page
  const navigateToUser = (userId: string) => {
    window.history.pushState({ adminNav: true, tab: "users", userId, mobileChat: false }, "");
    setHistoryDepth(d => d + 1);
    setSelectedUserId(userId);
  };

  // Go back one step in in-admin history
  const navigateBack = () => {
    if (historyDepth > 0) window.history.back();
  };

  const canGoBack = historyDepth > 0;

  // Keep ref in sync so WS handler always has the latest value (no stale closure)
  useEffect(() => { selectedRoomRef.current = selectedRoom; }, [selectedRoom]);

  // Fetch rooms via REST API — always enabled, fast poll on chat tab, slow background poll otherwise
  const { data: restRooms, refetch: refetchRooms } = useQuery<any[]>({
    queryKey: ["/api/admin/chat/rooms"],
    enabled: true,
    refetchInterval: tab === "chat" ? 3000 : 20000,
  });

  // Update rooms list from REST — source of truth
  useEffect(() => {
    if (!restRooms) return;
    setChatRoomsList(restRooms);
    setTotalUnread(restRooms.reduce((s: number, r: any) => s + (r.unreadCount ?? 0), 0));
  }, [restRooms]);

  // REST fallback for active room messages — catches new messages even if WS fails
  const { data: restRoomMessages } = useQuery<any[]>({
    queryKey: ["/api/admin/chat/rooms", selectedRoom?.id, "messages"],
    queryFn: () => fetch(`/api/admin/chat/rooms/${selectedRoom!.id}/messages`).then(r => r.json()),
    enabled: !!selectedRoom,
    refetchInterval: 4000,
  });

  // Merge REST room messages with WS messages — deduplicate by id
  useEffect(() => {
    if (!restRoomMessages) return;
    setChatMessages(prev => {
      const wsOnly = prev.filter(m => !restRoomMessages.find((rm: any) => rm.id === m.id));
      const merged = [...restRoomMessages, ...wsOnly].sort((a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
      return merged;
    });
  }, [restRoomMessages]);

  // WebSocket handler — real-time updates on top of REST data
  useEffect(() => {
    return chatAddHandler((msg) => {
      if (msg.type === "rooms_list") {
        setChatRoomsList(msg.rooms);
        setTotalUnread(msg.rooms.reduce((s: number, r: ChatRoom) => s + r.unreadCount, 0));
      }
      if (msg.type === "history") {
        if (msg.roomId === selectedRoomRef.current?.id) setChatMessages(msg.messages);
      }
      if (msg.type === "message") {
        if (msg.message.roomId === selectedRoomRef.current?.id) {
          setChatMessages(prev => prev.find(m => m.id === msg.message.id) ? prev : [...prev, msg.message]);
        }
      }
      if (msg.type === "new_message_notify") {
        setChatRoomsList(prev => prev.map(r => r.id === msg.roomId ? { ...r, unreadCount: r.unreadCount + 1 } : r));
        setTotalUnread(n => n + 1);
        // Also refresh rooms list from REST to get latest lastMessage preview
        refetchRooms();
      }
      if (msg.type === "typing" && !msg.isAdmin) {
        setUserTyping(true);
        if (typingTimer.current) clearTimeout(typingTimer.current);
        typingTimer.current = setTimeout(() => setUserTyping(false), 2000);
      }
    });
  }, [chatAddHandler, refetchRooms]);

  // When WS connects, request fresh rooms list
  useEffect(() => {
    if (chatConnected) getRooms();
  }, [chatConnected, getRooms]);

  // When switching to chat tab, refresh rooms from REST
  useEffect(() => {
    if (tab === "chat") refetchRooms();
  }, [tab, refetchRooms]);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatMessages, userTyping]);

  const openRoom = (room: ChatRoom) => {
    setSelectedRoom(room);
    selectedRoomRef.current = room;
    setChatMessages([]);
    chatJoinRoom(room.id);
    setChatRoomsList(prev => prev.map(r => r.id === room.id ? { ...r, unreadCount: 0 } : r));
    setTotalUnread(prev => Math.max(0, prev - room.unreadCount));
    if (!showMobileChat) {
      // Push history so mobile back button returns to rooms list
      window.history.pushState({ adminNav: true, tab: "chat", userId: null, mobileChat: true }, "");
      setHistoryDepth(d => d + 1);
    }
    setShowMobileChat(true);
  };

  const handleAdminSend = () => {
    if (!chatInput.trim() || !selectedRoom) return;
    chatSendMsg(selectedRoom.id, chatInput.trim());
    setChatInput("");
  };

  const tabs: { key: AdminTab; label: string; icon: any; count?: number }[] = [
    { key: "overview", label: "Overview", icon: LayoutDashboard },
    { key: "users", label: "Users", icon: Users, count: stats?.totalUsers },
    { key: "transactions", label: "Transactions", icon: ArrowLeftRight, count: stats?.totalTransactions },
    { key: "support", label: "Support", icon: HeadphonesIcon, count: stats?.totalSupportMessages },
    { key: "chat", label: "Live Chat", icon: MessageCircle, count: totalUnread || undefined },
  ];

  const filterText = search.toLowerCase();
  const filteredUsers = (allUsers ?? []).filter(u =>
    !search || u.email?.toLowerCase().includes(filterText) || u.firstName?.toLowerCase().includes(filterText)
  );
  const filteredTxs = (allTxs ?? []).filter(t =>
    !search || t.type?.toLowerCase().includes(filterText) || t.note?.toLowerCase().includes(filterText)
  );
  const filteredMsgs = (supportMsgs ?? []).filter(m => {
    const matchesSearch = !search || m.email?.toLowerCase().includes(filterText) || m.subject?.toLowerCase().includes(filterText) || m.message?.toLowerCase().includes(filterText);
    const matchesStatus = supportFilter === "all" || m.status === supportFilter;
    return matchesSearch && matchesStatus;
  });
  const openCount = (supportMsgs ?? []).filter(m => m.status === "open").length;
  const resolvedCount = (supportMsgs ?? []).filter(m => m.status === "resolved").length;

  return (
    <div className="h-screen overflow-hidden bg-[hsl(var(--muted)/0.3)] flex w-full max-w-full">
      {/* Sidebar */}
      <aside className="hidden lg:flex flex-col w-64 bg-card border-r border-border h-screen sticky top-0 shrink-0">
        <div className="px-5 pt-6 pb-4 border-b border-border/50">
          <Logo />
          <div className="mt-3 flex items-center gap-2 px-3 py-2 rounded-xl bg-primary/10 border border-primary/20">
            <Shield className="w-4 h-4 text-primary shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-bold text-primary">Admin Panel</p>
              <p className="text-[10px] text-muted-foreground truncate">{isSuperAdmin ? "Super Admin" : "Admin"}</p>
            </div>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => navigateToTab(t.key)}
              data-testid={`admin-tab-${t.key}`}
              className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all ${
                tab === t.key
                  ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <t.icon className="w-4 h-4 shrink-0" />
              <span className="flex-1 text-left">{t.label}</span>
              {t.count !== undefined && (
                <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${tab === t.key ? "bg-white/20 text-white" : "bg-muted text-muted-foreground"}`}>
                  {t.count}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="p-4 border-t border-border/50 space-y-3">
          <Link href="/">
            <button className="w-full flex items-center gap-2 px-3 py-2.5 rounded-xl text-sm text-muted-foreground hover:bg-muted hover:text-foreground transition-all">
              <LayoutDashboard className="w-4 h-4" /> Back to App
            </button>
          </Link>
          <button
            onClick={() => logout()}
            className="w-full flex items-center gap-2 px-3 py-2.5 rounded-xl text-sm text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-all"
          >
            <LogOut className="w-4 h-4" /> Sign out
          </button>
          <div className="flex items-center gap-3 p-3 rounded-xl bg-muted/50 border border-border/50">
            {user?.profileImageUrl ? (
              <img src={user.profileImageUrl} className="w-8 h-8 rounded-full object-cover ring-2 ring-primary/20" alt="avatar" />
            ) : (
              <div className="w-8 h-8 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold">
                {(user?.firstName?.[0] || "A").toUpperCase()}
              </div>
            )}
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1">
                <p className="text-xs font-bold truncate">{user?.firstName || "Admin"}</p>
                {isSuperAdmin && <Crown className="w-3 h-3 text-yellow-500 shrink-0" />}
              </div>
              <p className="text-[10px] text-muted-foreground truncate">{isSuperAdmin ? "Super Admin" : "Admin"}</p>
            </div>
            <ThemeToggle />
          </div>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Top bar — two rows on mobile (branding + tabs), single row on desktop */}
        <header className="sticky top-0 z-40 bg-card/80 backdrop-blur-md border-b border-border/60 shrink-0">
          {/* Row 1: back button / logo / theme toggle */}
          <div className="flex items-center gap-2 px-4 lg:px-8 h-14 lg:h-16">
            {/* Desktop: optional back + section title */}
            <div className="hidden lg:flex items-center gap-2 flex-1">
              {canGoBack && (
                <button
                  onClick={navigateBack}
                  className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground shrink-0"
                  aria-label="Go back"
                  data-testid="btn-admin-back-desktop"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}
              <Shield className="w-5 h-5 text-primary" />
              <h1 className="text-lg font-bold">{tabs.find(t => t.key === tab)?.label}</h1>
            </div>

            {/* Mobile: logo and back */}
            <div className="flex lg:hidden items-center gap-2 flex-1 min-w-0">
              {canGoBack && (
                <button onClick={navigateBack} className="p-1.5 rounded-lg hover:bg-muted transition-colors shrink-0">
                  <ChevronLeft className="w-5 h-5 text-foreground" />
                </button>
              )}
              <Logo />
              <h1 className="text-sm font-bold truncate">{tabs.find(t => t.key === tab)?.label}</h1>
            </div>

            {/* Theme toggle (mobile + desktop) */}
            <div className="flex items-center gap-2">
              <ThemeToggle />
            </div>
          </div>

          {/* Row 2: tabs (mobile only) */}
          <div className="flex lg:hidden overflow-x-auto px-2 py-2 gap-1 scrollbar-hide">
            {tabs.map((t) => (
              <button
                key={t.key}
                onClick={() => navigateToTab(t.key)}
                data-testid={`admin-tab-mobile-${t.key}`}
                className={`flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all shrink-0 ${
                  tab === t.key
                    ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20"
                    : "bg-muted text-muted-foreground hover:bg-muted/80"
                }`}
              >
                <t.icon className="w-3.5 h-3.5" />
                {t.label}
              </button>
            ))}
          </div>
        </header>

        {/* Main content */}
        <main className="flex-1 overflow-hidden">
          {tab === "overview" && (
            <div className="h-full overflow-y-auto">
              <div className="p-6 lg:p-8 max-w-7xl mx-auto space-y-6">
                <div>
                  <h2 className="text-2xl font-bold">Dashboard</h2>
                  <p className="text-muted-foreground text-sm mt-1">System overview and key metrics</p>
                </div>

                {statsLoading ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                    {Array(4).fill(null).map((_, i) => <Skeleton key={i} className="h-[140px] rounded-2xl" />)}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                    <StatCard icon={Users} label="Total Users" value={stats?.totalUsers || 0} color="bg-gradient-to-br from-blue-500 to-cyan-500" />
                    <StatCard icon={ArrowLeftRight} label="Transactions" value={stats?.totalTransactions || 0} color="bg-gradient-to-br from-green-500 to-emerald-500" />
                    <StatCard icon={TrendingUp} label="Total Volume" value={`₦${parseFloat(stats?.totalVolume || "0").toLocaleString("en-NG", { maximumFractionDigits: 2 })}`} color="bg-gradient-to-br from-purple-500 to-pink-500" />
                    <StatCard icon={HeadphonesIcon} label="Support Messages" value={stats?.totalSupportMessages || 0} color="bg-gradient-to-br from-orange-500 to-red-500" />
                  </div>
                )}

                {/* Quick access to all sections */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Recent Users */}
                  <div className="bg-card border border-border/60 rounded-2xl p-6">
                    <div className="flex items-center justify-between mb-4">
                      <h3 className="font-bold flex items-center gap-2"><Users className="w-4 h-4" /> Recent Users</h3>
                      <button onClick={() => navigateToTab("users")} className="text-xs text-primary hover:underline">View all</button>
                    </div>
                    {usersLoading ? (
                      <div className="space-y-3">
                        {Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-10" />)}
                      </div>
                    ) : (allUsers ?? []).slice(0, 5).length === 0 ? (
                      <p className="text-xs text-muted-foreground">No users yet</p>
                    ) : (
                      <div className="space-y-2">
                        {(allUsers ?? []).slice(0, 5).map((u: any) => (
                          <button
                            key={u.id}
                            onClick={() => navigateToUser(u.id)}
                            className="w-full text-left p-2 rounded-lg hover:bg-muted transition-colors"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              {u.profileImageUrl ? (
                                <img src={u.profileImageUrl} className="w-8 h-8 rounded-full object-cover shrink-0" alt="avatar" />
                              ) : (
                                <div className="w-8 h-8 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0">
                                  {(u.firstName?.[0] || "U").toUpperCase()}
                                </div>
                              )}
                              <div className="flex-1 min-w-0">
                                <p className="text-xs font-bold truncate">{u.firstName || "Unknown"}</p>
                                <p className="text-[10px] text-muted-foreground truncate">{u.email}</p>
                              </div>
                              {(u.isAdmin || u.id === SUPER_ADMIN_ID) && <ShieldCheck className="w-3.5 h-3.5 text-yellow-500 shrink-0" />}
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Recent Transactions */}
                  <div className="bg-card border border-border/60 rounded-2xl p-6">
                    <div className="flex items-center justify-between mb-4">
                      <h3 className="font-bold flex items-center gap-2"><ArrowLeftRight className="w-4 h-4" /> Recent Transactions</h3>
                      <button onClick={() => navigateToTab("transactions")} className="text-xs text-primary hover:underline">View all</button>
                    </div>
                    {txsLoading ? (
                      <div className="space-y-3">
                        {Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-10" />)}
                      </div>
                    ) : (allTxs ?? []).slice(0, 5).length === 0 ? (
                      <p className="text-xs text-muted-foreground">No transactions yet</p>
                    ) : (
                      <div className="space-y-2">
                        {(allTxs ?? []).slice(0, 5).map((tx: any) => {
                          const Icon = getTxIcon(tx.type);
                          return (
                            <div key={tx.id} className="flex items-center gap-2 p-2 rounded-lg bg-muted/50">
                              <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${getTxColor(tx.type)}`}>
                                <Icon className="w-4 h-4" />
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-xs font-semibold truncate capitalize">{tx.type}</p>
                                <p className="text-[10px] text-muted-foreground truncate">{tx.note}</p>
                              </div>
                              <StatusBadge status={tx.status} />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === "users" && (
            <div className="h-full overflow-y-auto">
              <div className="p-6 lg:p-8 max-w-7xl mx-auto space-y-4">
                <div>
                  <h2 className="text-2xl font-bold">Users</h2>
                  <p className="text-muted-foreground text-sm mt-1">Manage user accounts and permissions</p>
                </div>

                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                  <Input
                    placeholder="Search users by name or email..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="pl-9 bg-card border-border"
                    data-testid="admin-users-search"
                  />
                </div>

                {selectedUserId ? (
                  <div className="space-y-6">
                    {userDetailLoading ? (
                      <div className="space-y-4">
                        {Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-20" />)}
                      </div>
                    ) : userDetail ? (
                      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                        {/* User Profile Card */}
                        <div className="lg:col-span-1 bg-card border border-border/60 rounded-2xl p-6 space-y-4">
                          <div className="flex flex-col items-center text-center">
                            {userDetail.user?.profileImageUrl ? (
                              <img src={userDetail.user.profileImageUrl} className="w-16 h-16 rounded-full object-cover ring-2 ring-primary/20 mb-3" alt="avatar" />
                            ) : (
                              <div className="w-16 h-16 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-lg font-bold mb-3">
                                {(userDetail.user?.firstName?.[0] || "U").toUpperCase()}
                              </div>
                            )}
                            <p className="font-bold">{userDetail.user?.firstName || "Unknown"} {userDetail.user?.lastName || ""}</p>
                            <p className="text-xs text-muted-foreground">{userDetail.user?.email}</p>
                            {userDetail.user?.isSuspended && (
                              <div className="mt-2 px-3 py-1 bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 rounded-lg text-xs font-semibold flex items-center gap-1">
                                <Ban className="w-3 h-3" /> Suspended
                              </div>
                            )}
                          </div>

                          <div className="border-t border-border/50 pt-4 space-y-2 text-sm">
                            <div className="flex items-center justify-between">
                              <span className="text-muted-foreground">Phone</span>
                              <span className="font-semibold">{userDetail.user?.phone || "N/A"}</span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-muted-foreground">Status</span>
                              <span className={`px-2 py-1 rounded text-xs font-semibold ${userDetail.user?.isSuspended ? "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400" : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"}`}>
                                {userDetail.user?.isSuspended ? "Suspended" : "Active"}
                              </span>
                            </div>
                            {userDetail.user?.isAdmin && (
                              <div className="flex items-center justify-between">
                                <span className="text-muted-foreground">Role</span>
                                <span className="flex items-center gap-1"><ShieldCheck className="w-3.5 h-3.5 text-yellow-500" /> Admin</span>
                              </div>
                            )}
                          </div>

                          {/* Balance Section */}
                          {userDetail.wallet && (
                            <div className="border-t border-border/50 pt-4 space-y-3">
                              <div>
                                <p className="text-xs text-muted-foreground mb-1">Wallet Balance</p>
                                <p className="text-2xl font-bold">₦{parseFloat(userDetail.wallet.balance).toLocaleString("en-NG", { maximumFractionDigits: 2 })}</p>
                              </div>
                              <div className="space-y-2">
                                <div>
                                  <label className="text-xs font-semibold mb-1 block">Amount</label>
                                  <Input
                                    type="number"
                                    placeholder="0.00"
                                    value={balanceAmount}
                                    onChange={(e) => setBalanceAmount(e.target.value)}
                                    className="bg-muted border-border text-sm"
                                    data-testid="admin-balance-input"
                                  />
                                </div>
                                <div>
                                  <label className="text-xs font-semibold mb-1 block">Mode</label>
                                  <div className="flex gap-2">
                                    <Button
                                      variant={balanceMode === "credit" ? "default" : "outline"}
                                      size="sm"
                                      onClick={() => setBalanceMode("credit")}
                                      className="flex-1"
                                      data-testid="admin-balance-credit"
                                    >
                                      <PlusCircle className="w-3.5 h-3.5 mr-1" /> Credit
                                    </Button>
                                    <Button
                                      variant={balanceMode === "debit" ? "default" : "outline"}
                                      size="sm"
                                      onClick={() => setBalanceMode("debit")}
                                      className="flex-1"
                                      data-testid="admin-balance-debit"
                                    >
                                      <MinusCircle className="w-3.5 h-3.5 mr-1" /> Debit
                                    </Button>
                                  </div>
                                </div>
                                <div>
                                  <label className="text-xs font-semibold mb-1 block">Note (optional)</label>
                                  <Input
                                    placeholder="Reason for adjustment..."
                                    value={balanceNote}
                                    onChange={(e) => setBalanceNote(e.target.value)}
                                    className="bg-muted border-border text-sm"
                                    data-testid="admin-balance-note"
                                  />
                                </div>
                                <Button
                                  onClick={handleBalanceSubmit}
                                  disabled={!balanceAmount || balanceMutation.isPending}
                                  className="w-full"
                                  data-testid="admin-balance-submit"
                                >
                                  {balanceMutation.isPending ? "Updating..." : "Update Balance"}
                                </Button>
                              </div>
                            </div>
                          )}

                          {/* Admin Role Toggle */}
                          {isSuperAdmin && userDetail.user?.id !== SUPER_ADMIN_ID && (
                            <div className="border-t border-border/50 pt-4 space-y-2">
                              <Button
                                variant={userDetail.user?.isAdmin ? "destructive" : "default"}
                                size="sm"
                                className="w-full"
                                onClick={() => {
                                  setSelectedUserForAdmin(userDetail.user);
                                  setAdminAction(userDetail.user?.isAdmin ? "revoke" : "grant");
                                  setShowAdminConfirm(true);
                                }}
                                data-testid={`admin-toggle-${userDetail.user?.id}`}
                              >
                                {userDetail.user?.isAdmin ? (
                                  <><UserX className="w-3.5 h-3.5 mr-1" /> Revoke Admin</> 
                                ) : (
                                  <><UserCheck className="w-3.5 h-3.5 mr-1" /> Grant Admin</>
                                )}
                              </Button>
                            </div>
                          )}

                          {/* Suspend / Unsuspend */}
                          {userDetail.user?.id !== SUPER_ADMIN_ID && (
                            <div className="border-t border-border/50 pt-4 space-y-2">
                              {!userDetail.user?.isSuspended ? (
                                <div className="space-y-2">
                                  <Input
                                    placeholder="Suspension reason (optional)..."
                                    value={suspendReason}
                                    onChange={(e) => setSuspendReason(e.target.value)}
                                    className="bg-muted border-border text-sm"
                                    data-testid="admin-suspend-reason"
                                  />
                                  <Button
                                    variant="destructive"
                                    size="sm"
                                    className="w-full"
                                    onClick={() => suspendMutation.mutate({ userId: userDetail.user.id, suspend: true, reason: suspendReason || undefined })}
                                    disabled={suspendMutation.isPending}
                                    data-testid="admin-suspend-btn"
                                  >
                                    <Ban className="w-3.5 h-3.5 mr-1" /> {suspendMutation.isPending ? "Suspending..." : "Suspend Account"}
                                  </Button>
                                </div>
                              ) : (
                                <Button
                                  size="sm"
                                  className="w-full"
                                  onClick={() => suspendMutation.mutate({ userId: userDetail.user.id, suspend: false })}
                                  disabled={suspendMutation.isPending}
                                  data-testid="admin-unsuspend-btn"
                                >
                                  <Undo2 className="w-3.5 h-3.5 mr-1" /> {suspendMutation.isPending ? "Reinstating..." : "Reinstate Account"}
                                </Button>
                              )}
                            </div>
                          )}
                        </div>

                        {/* User Transactions */}
                        <div className="lg:col-span-2 bg-card border border-border/60 rounded-2xl p-6">
                          <h3 className="font-bold mb-4 flex items-center gap-2">
                            <Receipt className="w-4 h-4" /> Recent Transactions ({userDetail.transactions?.length || 0})
                          </h3>
                          {userDetail.transactions && userDetail.transactions.length > 0 ? (
                            <div className="space-y-2 max-h-[500px] overflow-y-auto">
                              {userDetail.transactions.map((tx: any) => {
                                const Icon = getTxIcon(tx.type);
                                return (
                                  <div key={tx.id} className="flex items-center gap-3 p-3 rounded-lg bg-muted/50 hover:bg-muted transition-colors">
                                    <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${getTxColor(tx.type)}`}>
                                      <Icon className="w-5 h-5" />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                      <p className="text-xs font-semibold capitalize">{tx.type}</p>
                                      <p className="text-[10px] text-muted-foreground truncate">{tx.note}</p>
                                    </div>
                                    <div className="text-right shrink-0">
                                      <p className="text-xs font-bold">₦{parseFloat(tx.amount).toLocaleString("en-NG", { maximumFractionDigits: 2 })}</p>
                                      <StatusBadge status={tx.status} />
                                    </div>
                                    {isSuperAdmin && (
                                      <div className="flex gap-1 shrink-0">
                                        <select
                                          value={tx.status}
                                          onChange={(e) => txStatusMutation.mutate({ txId: tx.id, status: e.target.value })}
                                          className="text-xs px-2 py-1 rounded border border-border bg-card"
                                          data-testid={`admin-tx-status-${tx.id}`}
                                        >
                                          <option value="pending">Pending</option>
                                          <option value="completed">Completed</option>
                                          <option value="failed">Failed</option>
                                        </select>
                                        <Button
                                          variant="outline"
                                          size="sm"
                                          onClick={() => refundMutation.mutate(tx.id)}
                                          disabled={refundMutation.isPending}
                                          data-testid={`admin-refund-${tx.id}`}
                                        >
                                          <CornerUpLeft className="w-3.5 h-3.5" />
                                        </Button>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="text-xs text-muted-foreground">No transactions yet</p>
                          )}
                        </div>
                      </div>
                    ) : (
                      <p className="text-center text-muted-foreground">User not found</p>
                    )}
                  </div>
                ) : usersLoading ? (
                  <div className="space-y-3">
                    {Array(5).fill(null).map((_, i) => <Skeleton key={i} className="h-14" />)}
                  </div>
                ) : filteredUsers.length === 0 ? (
                  <div className="text-center py-12">
                    <Users className="w-12 h-12 mx-auto text-muted-foreground/30 mb-3" />
                    <p className="text-muted-foreground">No users found</p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {filteredUsers.map((u: any) => (
                      <button
                        key={u.id}
                        onClick={() => navigateToUser(u.id)}
                        data-testid={`admin-user-${u.id}`}
                        className="w-full flex items-center gap-4 p-4 bg-card border border-border/60 rounded-xl hover:border-primary/50 hover:shadow-md transition-all"
                      >
                        {u.profileImageUrl ? (
                          <img src={u.profileImageUrl} className="w-10 h-10 rounded-full object-cover ring-2 ring-primary/10" alt="avatar" />
                        ) : (
                          <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold">
                            {(u.firstName?.[0] || "U").toUpperCase()}
                          </div>
                        )}
                        <div className="flex-1 min-w-0 text-left">
                          <p className="text-sm font-semibold">{u.firstName || "Unknown"} {u.lastName || ""}</p>
                          <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {u.isSuspended && <Ban className="w-4 h-4 text-red-500" />}
                          {(u.isAdmin || u.id === SUPER_ADMIN_ID) && <ShieldCheck className="w-4 h-4 text-yellow-500" />}
                          <ChevronRight className="w-4 h-4 text-muted-foreground" />
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "transactions" && (
            <div className="h-full overflow-y-auto">
              <div className="p-6 lg:p-8 max-w-7xl mx-auto space-y-4">
                <div>
                  <h2 className="text-2xl font-bold">Transactions</h2>
                  <p className="text-muted-foreground text-sm mt-1">View and manage all system transactions</p>
                </div>

                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                  <Input
                    placeholder="Search by type or note..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="pl-9 bg-card border-border"
                    data-testid="admin-txs-search"
                  />
                </div>

                {txsLoading ? (
                  <div className="space-y-3">
                    {Array(5).fill(null).map((_, i) => <Skeleton key={i} className="h-16" />)}
                  </div>
                ) : filteredTxs.length === 0 ? (
                  <div className="text-center py-12">
                    <ArrowLeftRight className="w-12 h-12 mx-auto text-muted-foreground/30 mb-3" />
                    <p className="text-muted-foreground">No transactions found</p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {filteredTxs.map((tx: any) => {
                      const Icon = getTxIcon(tx.type);
                      return (
                        <div key={tx.id} className="flex items-center gap-4 p-4 bg-card border border-border/60 rounded-xl hover:border-primary/50 transition-all">
                          <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${getTxColor(tx.type)}`}>
                            <Icon className="w-5 h-5" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold capitalize">{tx.type}</p>
                            <p className="text-xs text-muted-foreground truncate">{tx.note}</p>
                            <p className="text-[10px] text-muted-foreground mt-0.5">{format(new Date(tx.createdAt), "dd MMM yyyy, HH:mm")}</p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-sm font-bold">₦{parseFloat(tx.amount).toLocaleString("en-NG", { maximumFractionDigits: 2 })}</p>
                            <StatusBadge status={tx.status} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "support" && (
            <div className="h-full overflow-y-auto">
              <div className="p-6 lg:p-8 max-w-7xl mx-auto space-y-4">
                <div>
                  <h2 className="text-2xl font-bold">Support Messages</h2>
                  <p className="text-muted-foreground text-sm mt-1">Manage customer support tickets</p>
                </div>

                <div className="flex gap-2 flex-wrap">
                  {(["all", "open", "resolved"] as const).map((f) => (
                    <Button
                      key={f}
                      variant={supportFilter === f ? "default" : "outline"}
                      size="sm"
                      onClick={() => setSupportFilter(f)}
                      data-testid={`admin-support-filter-${f}`}
                    >
                      {f === "all" ? "All" : f === "open" ? `Open (${openCount})` : `Resolved (${resolvedCount})`}
                    </Button>
                  ))}
                </div>

                {supportLoading ? (
                  <div className="space-y-3">
                    {Array(5).fill(null).map((_, i) => <Skeleton key={i} className="h-16" />)}
                  </div>
                ) : filteredMsgs.length === 0 ? (
                  <div className="text-center py-12">
                    <HeadphonesIcon className="w-12 h-12 mx-auto text-muted-foreground/30 mb-3" />
                    <p className="text-muted-foreground">No support messages</p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {filteredMsgs.map((m: any) => (
                      <div
                        key={m.id}
                        className={`p-4 bg-card border rounded-xl cursor-pointer transition-all ${expandedMsg === m.id ? "border-primary/50 shadow-lg" : "border-border/60 hover:border-primary/30"}`}
                        onClick={() => setExpandedMsg(expandedMsg === m.id ? null : m.id)}
                        data-testid={`admin-support-${m.id}`}
                      >
                        <div className="flex items-start justify-between gap-4">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-1">
                              <p className="text-sm font-semibold truncate">{m.subject}</p>
                              <span
                                className={`text-[10px] px-2 py-0.5 rounded-full font-bold shrink-0 ${
                                  m.status === "open"
                                    ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400"
                                    : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                                }`}
                              >
                                {m.status}
                              </span>
                            </div>
                            <p className="text-xs text-muted-foreground">{m.email}</p>
                            <p className="text-[10px] text-muted-foreground mt-1">{format(new Date(m.createdAt), "dd MMM yyyy, HH:mm")}</p>
                          </div>
                          {expandedMsg === m.id ? <ChevronUp className="w-4 h-4 text-muted-foreground shrink-0" /> : <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />}
                        </div>
                        {expandedMsg === m.id && (
                          <div className="mt-4 space-y-4 border-t border-border/50 pt-4">
                            <p className="text-sm whitespace-pre-wrap break-words">{m.message}</p>
                            <div className="flex gap-2">
                              <Button
                                size="sm"
                                variant={m.status === "open" ? "default" : "outline"}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  statusMutation.mutate({ id: m.id, status: "open" });
                                }}
                                disabled={statusMutation.isPending}
                                data-testid={`admin-support-status-open-${m.id}`}
                              >
                                <Clock className="w-3.5 h-3.5 mr-1" /> Open
                              </Button>
                              <Button
                                size="sm"
                                variant={m.status === "resolved" ? "default" : "outline"}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  statusMutation.mutate({ id: m.id, status: "resolved" });
                                }}
                                disabled={statusMutation.isPending}
                                data-testid={`admin-support-status-resolved-${m.id}`}
                              >
                                <CheckCircle2 className="w-3.5 h-3.5 mr-1" /> Resolved
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "chat" && (
            <div className="h-full flex gap-0">
              {/* Rooms list */}
              <div className={`${selectedRoom && showMobileChat ? "hidden" : ""} lg:flex flex-col w-full lg:w-80 bg-card border-r border-border/60 shrink-0`}>
                <div className="p-4 border-b border-border/50 sticky top-0 bg-card/95 backdrop-blur-sm">
                  <h2 className="text-lg font-bold">Live Chat</h2>
                  <p className="text-xs text-muted-foreground">{totalUnread > 0 && `${totalUnread} unread`}</p>
                </div>
                <div className="flex-1 overflow-y-auto space-y-1 p-2">
                  {chatRoomsList.length === 0 ? (
                    <p className="text-xs text-muted-foreground p-4 text-center">No conversations yet</p>
                  ) : (
                    chatRoomsList.map((room) => (
                      <button
                        key={room.id}
                        onClick={() => openRoom(room)}
                        className={`w-full text-left p-3 rounded-lg transition-all flex items-start gap-3 ${
                          selectedRoom?.id === room.id
                            ? "bg-primary text-primary-foreground shadow-lg"
                            : "hover:bg-muted text-foreground"
                        }`}
                        data-testid={`admin-chat-room-${room.id}`}
                      >
                        <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0">
                          {(room.userId?.[0] || "U").toUpperCase()}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold truncate">{room.userId}</p>
                          <p className="text-[10px] opacity-75 truncate">{room.lastMessage || "No messages"}</p>
                        </div>
                        {room.unreadCount > 0 && (
                          <span className="bg-red-500 text-white text-[10px] px-2 py-0.5 rounded-full font-bold shrink-0">
                            {room.unreadCount}
                          </span>
                        )}
                      </button>
                    ))
                  )}
                </div>
              </div>

              {/* Chat window */}
              {selectedRoom ? (
                <div className={`${!showMobileChat ? "hidden" : ""} lg:flex flex-col flex-1 bg-background`}>
                  <div className="flex items-center justify-between p-4 border-b border-border/60 bg-card/95 backdrop-blur-sm shrink-0">
                    <div className="flex items-center gap-3 flex-1 min-w-0">
                      <button onClick={() => setSelectedRoom(null)} className="lg:hidden p-1.5 hover:bg-muted rounded-lg" data-testid="admin-chat-back">
                        <ChevronLeft className="w-5 h-5" />
                      </button>
                      <div className="min-w-0">
                        <p className="font-semibold truncate">{selectedRoom.userId}</p>
                        <p className="text-xs text-muted-foreground">{selectedRoom.status}</p>
                      </div>
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto p-4 space-y-3 flex flex-col-reverse">
                    <div ref={chatBottomRef} />
                    {userTyping && (
                      <div className="flex items-end gap-2">
                        <Circle className="w-2 h-2 animate-bounce text-muted-foreground" />
                        <p className="text-xs text-muted-foreground italic">User is typing...</p>
                      </div>
                    )}
                    {chatMessages.map((msg: any) => (
                      <div
                        key={msg.id}
                        className={`flex gap-2 ${msg.isAdmin ? "flex-row-reverse" : ""}`}
                        data-testid={`admin-chat-msg-${msg.id}`}
                      >
                        <div className={`px-3 py-2 rounded-lg max-w-xs lg:max-w-md break-words ${msg.isAdmin ? "bg-primary text-primary-foreground" : "bg-muted"}`}>
                          <p className="text-sm">{msg.content}</p>
                          <p className="text-xs opacity-70 mt-1">{format(new Date(msg.createdAt), "HH:mm")}</p>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="p-4 border-t border-border/60 bg-card/95 backdrop-blur-sm shrink-0">
                    <div className="flex gap-2">
                      <Input
                        placeholder="Type a message..."
                        value={chatInput}
                        onChange={(e) => {
                          setChatInput(e.target.value);
                          chatSendTyping(selectedRoom.id);
                        }}
                        onKeyPress={(e) => {
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            handleAdminSend();
                          }
                        }}
                        className="bg-muted border-border"
                        data-testid="admin-chat-input"
                      />
                      <Button
                        size="icon"
                        onClick={handleAdminSend}
                        disabled={!chatInput.trim()}
                        data-testid="admin-chat-send"
                      >
                        <Send className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="hidden lg:flex flex-col items-center justify-center flex-1 text-muted-foreground">
                  <MessageCircle className="w-12 h-12 mb-3 opacity-30" />
                  <p>Select a conversation to start chatting</p>
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Admin Role Confirmation Modal */}
      {showAdminConfirm && selectedUserForAdmin && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-card border border-border rounded-2xl p-6 max-w-sm w-full space-y-4">
            <div className="space-y-2">
              <h2 className="text-xl font-bold">
                {adminAction === "grant" ? "Grant Admin Access?" : "Revoke Admin Access?"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {adminAction === "grant" 
                  ? `Give admin access to ${selectedUserForAdmin.email}?` 
                  : `Remove admin access from ${selectedUserForAdmin.email}?`}
              </p>
            </div>
            <div className="flex gap-3 pt-4">
              <Button
                variant="outline"
                onClick={() => setShowAdminConfirm(false)}
                className="flex-1"
                data-testid="admin-role-cancel"
              >
                Cancel
              </Button>
              <Button
                variant={adminAction === "grant" ? "default" : "destructive"}
                onClick={() => {
                  roleMutation.mutate({
                    userId: selectedUserForAdmin.id,
                    makeAdmin: adminAction === "grant"
                  });
                  setShowAdminConfirm(false);
                }}
                disabled={roleMutation.isPending}
                className="flex-1"
                data-testid="admin-role-confirm"
              >
                {roleMutation.isPending ? "Processing..." : "Confirm"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
