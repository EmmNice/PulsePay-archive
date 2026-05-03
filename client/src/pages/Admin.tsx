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

type AdminTab = "overview" | "users" | "transactions" | "support" | "chat" | "admin-members";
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
  const { user, isLoading: userLoading, logout } = useAuth();
  const { toast } = useToast();
  const [tab, setTab] = useState<AdminTab>("overview");
  const [search, setSearch] = useState("");
  const [supportFilter, setSupportFilter] = useState<SupportFilter>("all");
  const [expandedMsg, setExpandedMsg] = useState<number | null>(null);
  const [selectedUserForAdmin, setSelectedUserForAdmin] = useState<any | null>(null);
  const [showAdminConfirm, setShowAdminConfirm] = useState(false);
  const [adminAction, setAdminAction] = useState<"grant" | "revoke">("grant");
  
  // Safe check: default to false if user is null, loading, or doesn't have isSuperAdmin
  const isSuperAdmin = !userLoading && user && user.isSuperAdmin === true;

  // Show loading state while user data is being fetched
  if (userLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );
  }

  // Fallback: if user is not loaded, show error
  if (!user) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <p className="text-muted-foreground mb-4">Unable to load admin panel</p>
          <button
            onClick={() => window.location.href = "/"}
            className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold hover:opacity-90"
          >
            Return Home
          </button>
        </div>
      </div>
    );
  }

  // ── In-admin navigation depth tracker ─────────────────────────
  const [historyDepth, setHistoryDepth] = useState(0);

  const { data: stats, isLoading: statsLoading, error: statsError } = useQuery<{
    totalUsers: number; totalTransactions: number; totalVolume: string; totalSupportMessages: number;
  }>({ queryKey: ["/api/admin/stats"], retry: 1 });

  const { data: allUsers, isLoading: usersLoading, error: usersError } = useQuery<any[]>({
    queryKey: ["/api/admin/users"],
    enabled: tab === "users" || tab === "overview" || tab === "admin-members",
    retry: 1,
  });

  const { data: allTxs, isLoading: txsLoading, error: txsError } = useQuery<any[]>({
    queryKey: ["/api/admin/transactions"],
    enabled: tab === "transactions" || tab === "overview",
    retry: 1,
  });

  const { data: supportMsgs, isLoading: supportLoading, error: supportError } = useQuery<any[]>({
    queryKey: ["/api/admin/support"],
    enabled: tab === "support",
    retry: 1,
  });

  // Check for permission errors
  if (statsError || usersError || txsError || supportError) {
    const error = statsError || usersError || txsError || supportError;
    const errorMsg = error instanceof Error ? error.message : "Permission denied";
    if (errorMsg.includes("403")) {
      return (
        <div className="flex items-center justify-center min-h-screen">
          <div className="text-center">
            <p className="text-muted-foreground mb-4">You do not have permission to access the admin panel.</p>
            <button
              onClick={() => window.location.href = "/dashboard"}
              className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold hover:opacity-90"
            >
              Go to Dashboard
            </button>
          </div>
        </div>
      );
    }
  }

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

  // Calculate adminUsers first (used in tabs)
  const adminUsers = (allUsers ?? []).filter(u => u.isAdmin || u.id === SUPER_ADMIN_ID);

  const tabs: { key: AdminTab; label: string; icon: any; count?: number }[] = [
    { key: "overview", label: "Overview", icon: LayoutDashboard },
    { key: "users", label: "Users", icon: Users, count: stats?.totalUsers },
    ...(isSuperAdmin ? [{ key: "admin-members" as const, label: "Admin Members", icon: Crown, count: adminUsers.length }] : []),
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

            {/* Mobile: optional back + logo + ADMIN badge */}
            <div className="lg:hidden flex items-center gap-1.5 flex-1 min-w-0">
              {canGoBack && (
                <button
                  onClick={navigateBack}
                  className="p-1.5 -ml-1 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground shrink-0"
                  aria-label="Go back"
                  data-testid="btn-admin-back"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}
              <Logo />
              <span className="text-[11px] px-2 py-0.5 bg-primary/10 text-primary rounded-lg font-bold shrink-0">ADMIN</span>
            </div>

            {/* Theme toggle — always right, both mobile and desktop */}
            <div className="shrink-0">
              <ThemeToggle />
            </div>
          </div>

          {/* Row 2 (mobile only): full-width scrollable tab strip */}
          <div
            className="lg:hidden overflow-x-auto border-t border-border/30 bg-card/40 px-3 py-2"
            style={{ scrollbarWidth: "none", WebkitOverflowScrolling: "touch" } as React.CSSProperties}
          >
            <div className="flex gap-1.5" style={{ width: "max-content" }}>
              {tabs.map(t => (
                <button
                  key={t.key}
                  onClick={() => navigateToTab(t.key)}
                  data-testid={`mobile-tab-${t.key}`}
                  className={`flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-all ${
                    tab === t.key ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
                  }`}
                >
                  {t.label}
                  {t.count !== undefined && t.count > 0 && (
                    <span className={`text-[10px] font-bold px-1 rounded-full ${
                      tab === t.key ? "bg-white/25 text-white" : "bg-background/60 text-muted-foreground"
                    }`}>{t.count}</span>
                  )}
                </button>
              ))}
            </div>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto p-4 lg:p-8 space-y-6 pb-10 min-h-0">

          {/* Search bar */}
          {tab !== "overview" && (
            <div className="relative max-w-sm">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder={`Search ${tab}...`}
                className="w-full pl-9 pr-9 py-2.5 rounded-xl border border-border bg-card text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                data-testid="input-admin-search"
              />
              {search && (
                <button onClick={() => setSearch("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          )}

          {/* ── OVERVIEW ── */}
          {tab === "overview" && (
            <div className="space-y-6">
              {/* Stats */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {statsLoading ? [1,2,3,4].map(i => (
                  <div key={i} className="bg-card border border-border/60 rounded-2xl p-5"><Skeleton className="h-12 w-12 rounded-2xl mb-3" /><Skeleton className="h-7 w-20 mb-1" /><Skeleton className="h-4 w-24" /></div>
                )) : (<>
                  <StatCard icon={Users} label="Total Users" value={stats?.totalUsers ?? 0} color="bg-blue-500" />
                  <StatCard icon={ArrowLeftRight} label="Transactions" value={stats?.totalTransactions ?? 0} color="bg-purple-500" />
                  <StatCard icon={TrendingUp} label="Total Volume" value={`₦${Number(stats?.totalVolume ?? 0).toLocaleString()}`} color="bg-green-500" />
                  <StatCard icon={HeadphonesIcon} label="Support Msgs" value={stats?.totalSupportMessages ?? 0} color="bg-orange-500" />
                </>)}
              </div>

              {/* Admin Members */}
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="flex items-center justify-between p-5 border-b border-border/50">
                  <div className="flex items-center gap-2">
                    <Shield className="w-5 h-5 text-primary" />
                    <h2 className="font-bold text-base">Admin Members</h2>
                    <span className="text-xs px-2 py-0.5 rounded-full bg-primary/10 text-primary font-bold">{adminUsers.length}</span>
                  </div>
                  {isSuperAdmin && (
                    <button onClick={() => navigateToTab("users")} className="text-xs text-primary font-semibold hover:underline">
                      Manage →
                    </button>
                  )}
                </div>
                <div className="divide-y divide-border/50">
                  {usersLoading ? [1,2].map(i => (
                    <div key={i} className="flex items-center gap-3 p-4"><Skeleton className="w-10 h-10 rounded-full" /><div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-32" /><Skeleton className="h-3 w-48" /></div></div>
                  )) : adminUsers.length === 0 ? (
                    <div className="py-10 text-center text-muted-foreground text-sm">No admin members yet</div>
                  ) : adminUsers.map((u: any) => (
                    <div key={u.id} className="flex items-center gap-3 p-4">
                      <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm shrink-0">
                        {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-semibold truncate">{u.firstName || "—"} {u.lastName || ""}</p>
                          {u.id === SUPER_ADMIN_ID && <Crown className="w-3.5 h-3.5 text-yellow-500 shrink-0" />}
                        </div>
                        <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                      </div>
                      <span className={`text-[10px] px-2.5 py-1 rounded-full font-bold ${u.id === SUPER_ADMIN_ID ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400" : "bg-primary/10 text-primary"}`}>
                        {u.id === SUPER_ADMIN_ID ? "Super Admin" : "Admin"}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Two column: recent users + recent transactions */}
              <div className="grid lg:grid-cols-2 gap-5">
                {/* Recent users */}
                <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                  <div className="flex items-center justify-between p-5 border-b border-border/50">
                    <h2 className="font-bold text-sm">Recent Users</h2>
                    <button onClick={() => navigateToTab("users")} className="text-xs text-primary font-semibold hover:underline">View all</button>
                  </div>
                  <div className="divide-y divide-border/50">
                    {usersLoading ? [1,2,3].map(i => (
                      <div key={i} className="flex items-center gap-3 p-4"><Skeleton className="w-9 h-9 rounded-full" /><div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-28" /><Skeleton className="h-3 w-40" /></div></div>
                    )) : (allUsers ?? []).slice(0, 5).map((u: any) => (
                      <div key={u.id} className="flex items-center gap-3 p-3.5">
                        <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0">
                          {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold truncate">{u.firstName || "—"}</p>
                          <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                        </div>
                        <p className="text-sm font-bold shrink-0">₦{Number(u.balance).toLocaleString()}</p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Recent transactions */}
                <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                  <div className="flex items-center justify-between p-5 border-b border-border/50">
                    <h2 className="font-bold text-sm">Recent Transactions</h2>
                    <button onClick={() => navigateToTab("transactions")} className="text-xs text-primary font-semibold hover:underline">View all</button>
                  </div>
                  <div className="divide-y divide-border/50">
                    {txsLoading ? [1,2,3].map(i => (
                      <div key={i} className="flex items-center gap-3 p-4"><Skeleton className="w-10 h-10 rounded-xl" /><div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-36" /><Skeleton className="h-3 w-24" /></div><Skeleton className="h-4 w-14" /></div>
                    )) : (allTxs ?? []).slice(0, 5).map((t: any) => {
                      const TxIcon = getTxIcon(t.type);
                      return (
                        <div key={t.id} className="flex items-center gap-3 p-3.5">
                          <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${getTxColor(t.type)}`}>
                            <TxIcon className="w-4 h-4" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold truncate">{t.note || t.type}</p>
                            <p className="text-xs text-muted-foreground">{t.createdAt ? format(new Date(t.createdAt), "MMM d, h:mm a") : "—"}</p>
                          </div>
                          <p className="text-sm font-bold shrink-0">₦{Number(t.amount).toLocaleString()}</p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── USERS ── */}
          {tab === "users" && (
            <div className="flex flex-col lg:flex-row gap-5 lg:items-start">
              {/* User list — hidden on mobile when a user is selected */}
              <div className={`flex-1 min-w-0 bg-card border border-border/60 rounded-2xl overflow-hidden ${selectedUserId ? "hidden lg:block" : "block"}`}>
                <div className="p-5 border-b border-border/50 flex items-center justify-between">
                  <h2 className="font-bold text-base">All Users <span className="text-muted-foreground font-normal text-sm">({filteredUsers.length})</span></h2>
                  <div className="text-xs text-muted-foreground bg-muted px-3 py-1.5 rounded-lg">
                    Click a user to view &amp; manage
                  </div>
                </div>
                {usersLoading ? (
                  <div className="divide-y divide-border/50">
                    {[1,2,3,4,5].map(i => (
                      <div key={i} className="flex items-center gap-3 p-4"><Skeleton className="w-10 h-10 rounded-full shrink-0" /><div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-36" /><Skeleton className="h-3 w-48" /></div><Skeleton className="h-8 w-24 rounded-lg" /></div>
                    ))}
                  </div>
                ) : filteredUsers.length === 0 ? (
                  <div className="py-16 text-center text-muted-foreground"><Users className="w-10 h-10 mx-auto mb-3 opacity-30" /><p>No users found</p></div>
                ) : (
                  <div className="divide-y divide-border/50">
                    {filteredUsers.map((u: any) => {
                      const isSA = u.id === SUPER_ADMIN_ID;
                      const isUserAdmin = u.isAdmin || isSA;
                      const isSelected = selectedUserId === u.id;
                      return (
                        <div
                          key={u.id}
                          className={`flex items-center gap-3 p-4 cursor-pointer transition-colors ${isSelected ? "bg-primary/8 border-l-2 border-l-primary" : "hover:bg-muted/30"}`}
                          onClick={() => { if (isSelected) navigateBack(); else navigateToUser(u.id); }}
                          data-testid={`admin-user-${u.id}`}
                        >
                          <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm shrink-0">
                            {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <p className="text-sm font-semibold">{u.firstName || "—"} {u.lastName || ""}</p>
                              {isSA && <Crown className="w-3.5 h-3.5 text-yellow-500 shrink-0" />}
                              {isUserAdmin && !isSA && <ShieldCheck className="w-3.5 h-3.5 text-primary shrink-0" />}
                              {u.isSuspended && <Ban className="w-3.5 h-3.5 text-red-500 shrink-0" />}
                            </div>
                            <p className="text-xs text-muted-foreground truncate">{u.email || "No email"}</p>
                            {u.isSuspended && <p className="text-[10px] text-red-500 font-semibold mt-0.5">Suspended{u.suspendedReason ? ": " + u.suspendedReason : ""}</p>}
                            {!u.isSuspended && u.createdAt && <p className="text-[10px] text-muted-foreground/60 mt-0.5">Joined {format(new Date(u.createdAt), "MMM d, yyyy")}</p>}
                          </div>
                          <div className="flex items-center gap-3 shrink-0">
                            <p className="text-sm font-bold">₦{Number(u.balance).toLocaleString()}</p>
                            <ChevronRight className={`w-4 h-4 text-muted-foreground transition-transform ${isSelected ? "rotate-90 text-primary" : ""}`} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* User detail panel — full width on mobile, w-96 sidebar on desktop */}
              {selectedUserId && (
                <div className="w-full lg:w-96 lg:shrink-0 bg-card border border-border/60 rounded-2xl overflow-hidden flex flex-col lg:max-h-[calc(100vh-160px)] lg:sticky lg:top-6">
                  {userDetailLoading ? (
                    <div className="p-6 space-y-4">
                      <Skeleton className="h-16 w-16 rounded-full mx-auto" />
                      <Skeleton className="h-5 w-40 mx-auto" />
                      <Skeleton className="h-4 w-56 mx-auto" />
                      <Skeleton className="h-20 w-full rounded-xl" />
                      <Skeleton className="h-32 w-full rounded-xl" />
                    </div>
                  ) : (userDetail && userDetail.user) ? (() => {
                    const u = userDetail.user;
                    const wallet = userDetail.wallet;
                    const txs = userDetail.transactions ?? [];
                    const chatRoom = userDetail.chatRoom;
                    const isSA = u.id === SUPER_ADMIN_ID;
                    const isUserAdmin = u.isAdmin || isSA;
                    return (
                      <div className="flex flex-col overflow-hidden h-full">
                        {/* Panel header */}
                        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border/50 shrink-0">
                          <div className="flex items-center gap-2">
                            <button
                              onClick={() => navigateBack()}
                              className="lg:hidden p-1 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
                              aria-label="Back to users"
                            >
                              <ChevronLeft className="w-4 h-4" />
                            </button>
                            <p className="font-bold text-sm">User Profile</p>
                          </div>
                          <button onClick={() => navigateBack()} className="text-muted-foreground hover:text-foreground transition-colors">
                            <X className="w-4 h-4" />
                          </button>
                        </div>

                        <div className="flex-1 overflow-y-auto p-5 space-y-5">
                          {/* Avatar + name */}
                          <div className="flex flex-col items-center text-center gap-2">
                            <div className="w-16 h-16 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-2xl font-bold">
                              {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                            </div>
                            <div>
                              <div className="flex items-center justify-center gap-1.5">
                                <p className="font-bold text-base">{u.firstName || "—"} {u.lastName || ""}</p>
                                {isSA && <Crown className="w-4 h-4 text-yellow-500" />}
                                {isUserAdmin && !isSA && <ShieldCheck className="w-4 h-4 text-primary" />}
                              </div>
                              <div className="flex items-center justify-center gap-1 text-xs text-muted-foreground mt-0.5">
                                <Mail className="w-3 h-3" />
                                {u.email || "No email"}
                              </div>
                              {u.phone && (
                                <div className="flex items-center justify-center gap-1 text-xs text-muted-foreground mt-0.5">
                                  <Phone className="w-3 h-3" />
                                  {u.phone}
                                </div>
                              )}
                              {u.createdAt && (
                                <div className="flex items-center justify-center gap-1 text-xs text-muted-foreground mt-0.5">
                                  <CalendarDays className="w-3 h-3" />
                                  Joined {format(new Date(u.createdAt), "MMM d, yyyy")}
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Wallet balance */}
                          <div className="bg-gradient-to-br from-primary to-accent rounded-2xl p-4 text-white">
                            <div className="flex items-center gap-2 mb-1">
                              <Wallet className="w-4 h-4 opacity-80" />
                              <p className="text-xs font-semibold opacity-80">Wallet Balance</p>
                            </div>
                            <p className="text-2xl font-bold">₦{Number(wallet?.balance ?? 0).toLocaleString()}</p>
                            <p className="text-xs opacity-60 mt-0.5">{wallet ? `Wallet #${wallet.id}` : "No wallet"}</p>
                          </div>

                          {/* Suspended banner */}
                          {u.isSuspended && (
                            <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800">
                              <Ban className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                              <div>
                                <p className="text-xs font-bold text-red-700 dark:text-red-400">Account Suspended</p>
                                {u.suspendedReason && <p className="text-[11px] text-red-600 dark:text-red-400/80 mt-0.5">{u.suspendedReason}</p>}
                              </div>
                            </div>
                          )}

                          {/* Action buttons */}
                          <div className="grid grid-cols-2 gap-2">
                            {chatRoom && (
                              <button
                                onClick={() => openUserChat(chatRoom)}
                                className="flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl bg-primary/10 text-primary hover:bg-primary/20 transition-colors text-xs font-semibold"
                                data-testid={`btn-open-chat-${u.id}`}
                              >
                                <MessageCircle className="w-4 h-4" />
                                Open Chat
                              </button>
                            )}
                          </div>

                          {/* Suspend / Unsuspend section */}
                          {!isSA && (
                            <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-3">
                              <p className="text-xs font-bold text-foreground">Account Suspension</p>
                              {u.isSuspended ? (
                                <button
                                  onClick={() => suspendMutation.mutate({ userId: u.id, suspend: false })}
                                  disabled={suspendMutation.isPending}
                                  className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-green-500 hover:bg-green-600 text-white text-xs font-bold transition-colors disabled:opacity-50"
                                  data-testid={`btn-unsuspend-${u.id}`}
                                >
                                  <Undo2 className="w-4 h-4" />
                                  {suspendMutation.isPending ? "Processing..." : "Reinstate Account"}
                                </button>
                              ) : (
                                <>
                                  <input
                                    type="text"
                                    placeholder="Reason for suspension..."
                                    value={suspendReason}
                                    onChange={e => setSuspendReason(e.target.value)}
                                    className="w-full px-3 py-2 rounded-xl border border-border bg-card text-sm focus:outline-none focus:ring-2 focus:ring-red-400/30"
                                    data-testid={`input-suspend-reason-${u.id}`}
                                  />
                                  <button
                                    onClick={() => suspendMutation.mutate({ userId: u.id, suspend: true, reason: suspendReason.trim() || undefined })}
                                    disabled={suspendMutation.isPending}
                                    className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-red-500 hover:bg-red-600 text-white text-xs font-bold transition-colors disabled:opacity-50"
                                    data-testid={`btn-suspend-${u.id}`}
                                  >
                                    <Ban className="w-4 h-4" />
                                    {suspendMutation.isPending ? "Processing..." : "Suspend Account"}
                                  </button>
                                </>
                              )}
                            </div>
                          )}

                          {/* Balance adjustment */}
                          <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-3">
                            <p className="text-xs font-bold text-foreground">Adjust Wallet Balance</p>
                            <div className="flex gap-2">
                              <button
                                onClick={() => setBalanceMode("credit")}
                                className={`flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-semibold transition-colors ${balanceMode === "credit" ? "bg-green-500 text-white" : "bg-card border border-border text-muted-foreground hover:border-green-400"}`}
                              >
                                <PlusCircle className="w-3.5 h-3.5" /> Credit
                              </button>
                              <button
                                onClick={() => setBalanceMode("debit")}
                                className={`flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-semibold transition-colors ${balanceMode === "debit" ? "bg-red-500 text-white" : "bg-card border border-border text-muted-foreground hover:border-red-400"}`}
                              >
                                <MinusCircle className="w-3.5 h-3.5" /> Debit
                              </button>
                            </div>
                            <input
                              type="number"
                              placeholder="Amount (₦)"
                              value={balanceAmount}
                              onChange={e => setBalanceAmount(e.target.value)}
                              className="w-full px-3 py-2 rounded-xl border border-border bg-card text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                              data-testid="input-balance-amount"
                            />
                            <input
                              type="text"
                              placeholder="Reason / note (optional)"
                              value={balanceNote}
                              onChange={e => setBalanceNote(e.target.value)}
                              className="w-full px-3 py-2 rounded-xl border border-border bg-card text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                              data-testid="input-balance-note"
                            />
                            <button
                              onClick={handleBalanceSubmit}
                              disabled={balanceMutation.isPending || !balanceAmount}
                              className={`w-full py-2.5 rounded-xl text-xs font-bold transition-colors ${
                                balanceMode === "credit"
                                  ? "bg-green-500 hover:bg-green-600 text-white disabled:opacity-50"
                                  : "bg-red-500 hover:bg-red-600 text-white disabled:opacity-50"
                              }`}
                              data-testid="btn-balance-submit"
                            >
                              {balanceMutation.isPending ? "Processing..." : `${balanceMode === "credit" ? "Credit" : "Debit"} ₦${balanceAmount || "0"}`}
                            </button>
                          </div>

                          {/* Recent transactions */}
                          <div>
                            <p className="text-xs font-bold text-foreground mb-2">Transactions ({txs.length})</p>
                            {txs.length === 0 ? (
                              <div className="py-6 text-center text-xs text-muted-foreground border border-border/40 rounded-xl">No transactions yet</div>
                            ) : (
                              <div className="space-y-2">
                                {txs.slice(0, 20).map((t: any) => {
                                  const TxIcon = getTxIcon(t.type);
                                  const isDebit = t.type === "debit" || (!!t.fromWalletId && t.type !== "topup" && t.type !== "credit");
                                  const alreadyRefunded = t.note?.includes("[Refunded]");
                                  return (
                                    <div key={t.id} className="p-2.5 rounded-xl bg-muted/30 border border-border/40 space-y-2">
                                      <div className="flex items-center gap-2.5">
                                        <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${getTxColor(t.type)}`}>
                                          <TxIcon className="w-3.5 h-3.5" />
                                        </div>
                                        <div className="flex-1 min-w-0">
                                          <p className="text-xs font-semibold truncate">{t.note || t.type}</p>
                                          <p className="text-[10px] text-muted-foreground">{t.createdAt ? format(new Date(t.createdAt), "MMM d · h:mm a") : "—"}</p>
                                        </div>
                                        <div className="flex flex-col items-end gap-1 shrink-0">
                                          <p className="text-xs font-bold">₦{Number(t.amount).toLocaleString()}</p>
                                          <select
                                            value={t.status}
                                            onChange={e => txStatusMutation.mutate({ txId: t.id, status: e.target.value })}
                                            className="text-[10px] border border-border rounded-md px-1.5 py-0.5 bg-card cursor-pointer focus:outline-none"
                                            data-testid={`select-tx-status-${t.id}`}
                                          >
                                            <option value="completed">Completed</option>
                                            <option value="pending">Pending</option>
                                            <option value="failed">Failed</option>
                                          </select>
                                        </div>
                                      </div>
                                      {/* Refund button — show for debit transactions that haven't been refunded yet */}
                                      {isDebit && !alreadyRefunded && (
                                        <button
                                          onClick={() => refundMutation.mutate(t.id)}
                                          disabled={refundMutation.isPending}
                                          className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-orange-100 hover:bg-orange-200 dark:bg-orange-900/20 dark:hover:bg-orange-900/40 text-orange-700 dark:text-orange-400 text-[11px] font-semibold transition-colors disabled:opacity-50"
                                          data-testid={`btn-refund-${t.id}`}
                                        >
                                          <CornerUpLeft className="w-3 h-3" />
                                          Refund ₦{Number(t.amount).toLocaleString()} to wallet
                                        </button>
                                      )}
                                      {alreadyRefunded && (
                                        <p className="text-[10px] text-center text-green-600 dark:text-green-400 font-semibold">✓ Refunded</p>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })() : (
                    <div className="py-10 text-center text-muted-foreground text-sm">Could not load user details</div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ── TRANSACTIONS ── */}
          {tab === "transactions" && (
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
              <div className="p-5 border-b border-border/50">
                <h2 className="font-bold text-base">All Transactions <span className="text-muted-foreground font-normal text-sm">({filteredTxs.length})</span></h2>
              </div>
              {txsLoading ? (
                <div className="divide-y divide-border/50">
                  {[1,2,3,4,5].map(i => (
                    <div key={i} className="flex items-center gap-3 p-4"><Skeleton className="w-10 h-10 rounded-xl shrink-0" /><div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-48" /><Skeleton className="h-3 w-24" /></div><Skeleton className="h-5 w-16" /></div>
                  ))}
                </div>
              ) : filteredTxs.length === 0 ? (
                <div className="py-16 text-center text-muted-foreground"><ArrowLeftRight className="w-10 h-10 mx-auto mb-3 opacity-30" /><p>No transactions found</p></div>
              ) : (
                <div className="divide-y divide-border/50">
                  {filteredTxs.map((t: any) => {
                    const TxIcon = getTxIcon(t.type);
                    const isIncomingTx = t.type === "topup" || t.type === "credit";
                    return (
                      <div key={t.id} className="flex items-center gap-3 p-4 hover:bg-muted/30 transition-colors" data-testid={`admin-tx-${t.id}`}>
                        <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${getTxColor(t.type)}`}>
                          <TxIcon className="w-5 h-5" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold truncate">{t.note || t.type}</p>
                          <p className="text-xs text-muted-foreground">{t.createdAt ? format(new Date(t.createdAt), "MMM d, yyyy · h:mm a") : "—"} · ID #{t.id}</p>
                        </div>
                        <div className="flex flex-col items-end gap-1.5 shrink-0">
                          <p className={`text-sm font-bold ${isIncomingTx ? "text-green-600 dark:text-green-400" : ""}`}>
                            {isIncomingTx ? "+" : "−"}₦{Number(t.amount).toLocaleString()}
                          </p>
                          <StatusBadge status={t.status} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ── SUPPORT ── */}
          {tab === "support" && (
            <div className="space-y-4">
              {/* Filter tabs */}
              <div className="flex items-center gap-2 flex-wrap">
                {([
                  { key: "all", label: "All", count: (supportMsgs ?? []).length },
                  { key: "open", label: "Open", count: openCount },
                  { key: "resolved", label: "Resolved", count: resolvedCount },
                ] as { key: SupportFilter; label: string; count: number }[]).map(f => (
                  <button
                    key={f.key}
                    onClick={() => setSupportFilter(f.key)}
                    className={`flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold transition-all ${
                      supportFilter === f.key
                        ? "bg-primary text-primary-foreground shadow-md shadow-primary/20"
                        : "bg-card border border-border text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {f.key === "open" && <Clock className="w-3.5 h-3.5" />}
                    {f.key === "resolved" && <CheckCircle2 className="w-3.5 h-3.5" />}
                    {f.label}
                    <span className={`text-xs px-1.5 py-0.5 rounded-full font-bold ${supportFilter === f.key ? "bg-white/20" : "bg-muted"}`}>
                      {f.count}
                    </span>
                  </button>
                ))}
              </div>

              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="p-5 border-b border-border/50 flex items-center justify-between">
                  <h2 className="font-bold text-base">
                    {supportFilter === "open" ? "Open Tickets" : supportFilter === "resolved" ? "Resolved Tickets" : "All Support Messages"}
                    <span className="text-muted-foreground font-normal text-sm ml-2">({filteredMsgs.length})</span>
                  </h2>
                  {openCount > 0 && (
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-orange-600 dark:text-orange-400 bg-orange-100 dark:bg-orange-900/20 px-3 py-1.5 rounded-full">
                      <AlertCircle className="w-3.5 h-3.5" />
                      {openCount} need{openCount === 1 ? "s" : ""} attention
                    </span>
                  )}
                </div>

                {supportLoading ? (
                  <div className="divide-y divide-border/50">
                    {[1,2,3].map(i => (
                      <div key={i} className="p-5 space-y-3">
                        <div className="flex justify-between"><Skeleton className="h-4 w-48" /><Skeleton className="h-6 w-20 rounded-full" /></div>
                        <Skeleton className="h-3 w-32" />
                        <Skeleton className="h-16 w-full rounded-xl" />
                      </div>
                    ))}
                  </div>
                ) : filteredMsgs.length === 0 ? (
                  <div className="py-16 text-center text-muted-foreground">
                    <CheckCircle2 className="w-10 h-10 mx-auto mb-3 opacity-30" />
                    <p className="font-medium">
                      {supportFilter === "open" ? "No open tickets — all clear!" : supportFilter === "resolved" ? "No resolved tickets yet" : "No support messages"}
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-border/50">
                    {filteredMsgs.map((m: any) => {
                      const isOpen = m.status !== "resolved";
                      const isExpanded = expandedMsg === m.id;
                      return (
                        <div key={m.id} className={`transition-colors ${isOpen ? "hover:bg-orange-50/50 dark:hover:bg-orange-900/10" : "hover:bg-muted/30"}`} data-testid={`admin-support-${m.id}`}>
                          {/* Header row — always visible */}
                          <div
                            className="flex items-start gap-3 p-5 cursor-pointer"
                            onClick={() => setExpandedMsg(isExpanded ? null : m.id)}
                          >
                            <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${isOpen ? "bg-orange-100 dark:bg-orange-900/20" : "bg-green-100 dark:bg-green-900/20"}`}>
                              {isOpen
                                ? <AlertCircle className="w-4 h-4 text-orange-500 dark:text-orange-400" />
                                : <CheckCircle2 className="w-4 h-4 text-green-600 dark:text-green-400" />
                              }
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <p className="text-sm font-bold truncate">{m.email}</p>
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-semibold shrink-0">{m.subject}</span>
                                <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold shrink-0 ${isOpen ? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400" : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"}`}>
                                  {isOpen ? "Open" : "Resolved"}
                                </span>
                              </div>
                              <p className="text-xs text-muted-foreground mt-0.5">
                                Received {m.createdAt ? format(new Date(m.createdAt), "MMM d, yyyy · h:mm a") : "—"}
                                {!isOpen && m.resolvedAt && ` · Resolved ${format(new Date(m.resolvedAt), "MMM d · h:mm a")}`}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  statusMutation.mutate({ id: m.id, status: isOpen ? "resolved" : "open" });
                                }}
                                disabled={statusMutation.isPending}
                                className={`flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg font-semibold transition-all ${
                                  isOpen
                                    ? "bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/20 dark:text-green-400"
                                    : "bg-muted text-muted-foreground hover:bg-orange-100 hover:text-orange-700 dark:hover:bg-orange-900/20 dark:hover:text-orange-400"
                                }`}
                                data-testid={`btn-support-status-${m.id}`}
                              >
                                {isOpen ? <><CheckCircle2 className="w-3.5 h-3.5" /> Resolve</> : <><RotateCcw className="w-3.5 h-3.5" /> Reopen</>}
                              </button>
                              {isExpanded ? <ChevronUp className="w-4 h-4 text-muted-foreground" /> : <ChevronDown className="w-4 h-4 text-muted-foreground" />}
                            </div>
                          </div>

                          {/* Expanded message body */}
                          {isExpanded && (
                            <div className="px-5 pb-5">
                              <div className="ml-12 p-4 bg-muted/50 rounded-xl border border-border/40">
                                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Message</p>
                                <p className="text-sm text-foreground/90 leading-relaxed">{m.message}</p>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── ADMIN MEMBERS ── */}
          {tab === "admin-members" && (
            isSuperAdmin ? (
            <div className="space-y-6">
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="flex items-center gap-3 p-5 border-b border-border/50">
                  <div className="flex-1">
                    <h2 className="font-bold text-base mb-3">Grant or Revoke Admin Access</h2>
                    <div className="relative">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                      <input
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        placeholder="Search by name or email..."
                        className="w-full pl-9 pr-9 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                        data-testid="input-admin-member-search"
                      />
                      {search && (
                        <button onClick={() => setSearch("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                          <X className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="divide-y divide-border/50 max-h-[600px] overflow-y-auto">
                  {usersLoading ? (
                    [1,2,3,4].map(i => (
                      <div key={i} className="flex items-center gap-3 p-4">
                        <Skeleton className="w-10 h-10 rounded-full" />
                        <div className="flex-1 space-y-1.5">
                          <Skeleton className="h-4 w-32" />
                          <Skeleton className="h-3 w-48" />
                        </div>
                        <Skeleton className="h-9 w-24 rounded-lg" />
                      </div>
                    ))
                  ) : filteredUsers.length === 0 ? (
                    <div className="py-12 text-center text-muted-foreground">
                      <Users className="w-10 h-10 mx-auto mb-3 opacity-30" />
                      {search ? "No users found" : "No users available"}
                    </div>
                  ) : (
                    filteredUsers.map((u: any) => {
                      const isSA = u.id === SUPER_ADMIN_ID;
                      const isUserAdmin = u.isAdmin || isSA;
                      return (
                        <div key={u.id} className="flex items-center gap-3 p-4 hover:bg-muted/30 transition-colors">
                          <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm shrink-0">
                            {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <p className="text-sm font-semibold truncate">{u.firstName || "—"} {u.lastName || ""}</p>
                              {isSA && <Crown className="w-3.5 h-3.5 text-yellow-500 shrink-0" />}
                              {isUserAdmin && !isSA && <ShieldCheck className="w-3.5 h-3.5 text-primary shrink-0" />}
                            </div>
                            <p className="text-xs text-muted-foreground truncate">{u.email || "No email"}</p>
                          </div>
                          {!isSA && (
                            <button
                              onClick={() => {
                                setSelectedUserForAdmin(u);
                                setAdminAction(isUserAdmin ? "revoke" : "grant");
                                setShowAdminConfirm(true);
                              }}
                              disabled={roleMutation.isPending}
                              className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors shrink-0 ${
                                isUserAdmin
                                  ? "bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/20 dark:text-red-400"
                                  : "bg-primary/10 text-primary hover:bg-primary/20"
                              }`}
                              data-testid={`btn-admin-toggle-${u.id}`}
                            >
                              {isUserAdmin ? "Revoke" : "Grant"}
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Confirmation Modal */}
              {showAdminConfirm && selectedUserForAdmin && (
                <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
                  <div className="bg-card border border-border rounded-2xl max-w-sm w-full p-6 space-y-4">
                    <div>
                      <h3 className="font-bold text-lg text-foreground">Confirm Admin Access Change</h3>
                      <p className="text-sm text-muted-foreground mt-1">
                        Are you sure you want to <span className="font-semibold">{adminAction === "grant" ? "grant" : "revoke"}</span> admin access to this user?
                      </p>
                    </div>
                    <div className="bg-muted/40 border border-border/50 rounded-xl p-4">
                      <p className="text-xs text-muted-foreground mb-2">User:</p>
                      <p className="font-semibold text-base">{selectedUserForAdmin.firstName || "—"} {selectedUserForAdmin.lastName || ""}</p>
                      <p className="text-xs text-muted-foreground mt-1">{selectedUserForAdmin.email}</p>
                    </div>
                    {adminAction === "grant" && (
                      <p className="text-xs text-orange-600 dark:text-orange-400 bg-orange-100 dark:bg-orange-900/20 p-3 rounded-lg">
                        <span className="font-semibold">⚠ Warning:</span> This user will gain access to all admin functions. Ensure you trust this user.
                      </p>
                    )}
                    <div className="flex gap-3 pt-2">
                      <button
                        onClick={() => setShowAdminConfirm(false)}
                        className="flex-1 px-4 py-2.5 rounded-lg border border-border hover:bg-muted transition-colors text-sm font-semibold"
                        data-testid="button-confirm-cancel"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={() => {
                          roleMutation.mutate({ userId: selectedUserForAdmin.id, makeAdmin: adminAction === "grant" });
                          setShowAdminConfirm(false);
                        }}
                        disabled={roleMutation.isPending}
                        className={`flex-1 px-4 py-2.5 rounded-lg text-white font-semibold transition-colors ${
                          adminAction === "grant"
                            ? "bg-primary hover:bg-primary/90 disabled:opacity-50"
                            : "bg-red-500 hover:bg-red-600 disabled:opacity-50"
                        }`}
                        data-testid="button-confirm-action"
                      >
                        {roleMutation.isPending ? "Processing..." : adminAction === "grant" ? "Grant Admin" : "Revoke Admin"}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
            ) : (
              <div className="flex items-center justify-center py-16">
                <div className="bg-card border border-border/60 rounded-2xl p-8 max-w-sm w-full text-center space-y-4">
                  <div className="w-14 h-14 rounded-full bg-red-100 dark:bg-red-900/20 flex items-center justify-center mx-auto">
                    <X className="w-6 h-6 text-red-600 dark:text-red-400" />
                  </div>
                  <h3 className="font-bold text-lg text-foreground">Access Denied</h3>
                  <p className="text-sm text-muted-foreground">You do not have permission to access this section.</p>
                  <p className="text-xs text-muted-foreground">Only Super Admin can manage admin roles.</p>
                  <button
                    onClick={() => navigateToTab("overview")}
                    className="w-full px-4 py-2.5 rounded-lg bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 transition-colors"
                    data-testid="button-admin-access-denied-back"
                  >
                    Go back to Overview
                  </button>
                </div>
              </div>
            )
          )}

          {/* ── LIVE CHAT ── */}
          {tab === "chat" && (
            <div className="flex gap-4 h-[calc(100vh-11.5rem)] lg:h-[calc(100vh-180px)] min-h-[400px]">
              {/* Rooms list — full width on mobile when not viewing a chat, sidebar on desktop */}
              <div className={`${showMobileChat ? "hidden lg:flex" : "flex"} flex-col w-full lg:w-72 lg:shrink-0 bg-card border border-border/60 rounded-2xl overflow-hidden`}>
                <div className="flex items-center justify-between px-4 py-3 border-b border-border/50">
                  <div className="flex items-center gap-2">
                    <MessageCircle className="w-4 h-4 text-primary" />
                    <span className="font-bold text-sm">Conversations</span>
                    {totalUnread > 0 && (
                      <span className="w-5 h-5 bg-red-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center">{totalUnread}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => refetchRooms()}
                      className="p-1 rounded-lg hover:bg-muted transition-colors"
                      title="Refresh conversations"
                      data-testid="button-refresh-rooms"
                    >
                      <RefreshCw className="w-3.5 h-3.5 text-muted-foreground" />
                    </button>
                    <div className={`flex items-center gap-1 text-[10px] font-semibold ${chatConnected ? "text-green-500" : "text-muted-foreground"}`}>
                      <Circle className={`w-2 h-2 fill-current ${chatConnected ? "text-green-500" : "text-muted-foreground"}`} />
                      {chatConnected ? "Live" : "Polling"}
                    </div>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto divide-y divide-border/40">
                  {chatRoomsList.length === 0 ? (
                    <div className="py-12 text-center text-sm text-muted-foreground">
                      <MessageCircle className="w-8 h-8 mx-auto mb-2 opacity-30" />
                      No conversations yet
                    </div>
                  ) : chatRoomsList.map(room => {
                    const name = room.firstName ? `${room.firstName} ${room.lastName || ""}`.trim() : room.email || `User #${room.userId.slice(-4)}`;
                    const isSelected = selectedRoom?.id === room.id;
                    return (
                      <button
                        key={room.id}
                        onClick={() => openRoom(room)}
                        data-testid={`admin-chat-room-${room.id}`}
                        className={`w-full flex items-start gap-3 px-4 py-3.5 text-left transition-colors ${isSelected ? "bg-primary/10 border-l-2 border-l-primary" : "hover:bg-muted/60"}`}
                      >
                        <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0 mt-0.5">
                          {(name[0] || "?").toUpperCase()}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-1">
                            <p className={`text-sm truncate font-semibold ${isSelected ? "text-primary" : "text-foreground"}`}>{name}</p>
                            {room.unreadCount > 0 && (
                              <span className="w-5 h-5 bg-red-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center shrink-0">{room.unreadCount}</span>
                            )}
                          </div>
                          <p className="text-[11px] text-muted-foreground truncate mt-0.5">
                            {room.lastMessage ? room.lastMessage.message : "No messages yet"}
                          </p>
                          {room.updatedAt && (
                            <p className="text-[10px] text-muted-foreground/60 mt-0.5">
                              {format(new Date(room.updatedAt), "MMM d · h:mm a")}
                            </p>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Chat window — hidden on mobile when showing rooms list */}
              <div className={`${showMobileChat ? "flex" : "hidden lg:flex"} flex-1 flex-col bg-card border border-border/60 rounded-2xl overflow-hidden`}>
                {!selectedRoom ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground">
                    <div className="w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center mb-4">
                      <MessageCircle className="w-8 h-8 text-primary" />
                    </div>
                    <p className="font-semibold text-foreground">Select a conversation</p>
                    <p className="text-sm mt-1">Choose a customer chat from the list to respond</p>
                  </div>
                ) : (
                  <>
                    {/* Chat header */}
                    <div className="flex items-center gap-3 px-4 py-3.5 border-b border-border/50 shrink-0">
                      {/* Back button — mobile only */}
                      <button
                        onClick={() => navigateBack()}
                        className="lg:hidden p-1.5 rounded-lg hover:bg-muted transition-colors shrink-0"
                        aria-label="Back to conversations"
                      >
                        <ChevronLeft className="w-5 h-5 text-muted-foreground" />
                      </button>
                      <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0">
                        {((selectedRoom.firstName || selectedRoom.email || "U")[0]).toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-bold text-sm truncate">
                          {selectedRoom.firstName ? `${selectedRoom.firstName} ${selectedRoom.lastName || ""}`.trim() : selectedRoom.email}
                        </p>
                        <p className="text-xs text-muted-foreground truncate">{selectedRoom.email}</p>
                      </div>
                      {userTyping && (
                        <div className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground italic">
                          <span className="flex gap-0.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "0ms" }} />
                            <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "150ms" }} />
                            <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "300ms" }} />
                          </span>
                          typing...
                        </div>
                      )}
                    </div>

                    {/* Messages */}
                    <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-muted/10">
                      {chatMessages.length === 0 && (
                        <div className="text-center py-8 text-sm text-muted-foreground">No messages yet. Start the conversation!</div>
                      )}
                      {chatMessages.map(m => (
                        <div key={m.id} className={`flex ${m.isAdmin ? "justify-end" : "justify-start"}`}>
                          <div className={`max-w-[70%] px-4 py-2.5 rounded-2xl text-sm leading-relaxed ${
                            m.isAdmin
                              ? "bg-primary text-primary-foreground rounded-tr-sm"
                              : "bg-card border border-border/60 text-foreground rounded-tl-sm"
                          }`}>
                            {!m.isAdmin && <p className="text-[10px] font-bold text-primary mb-0.5">{m.senderName}</p>}
                            {m.message}
                            <p className={`text-[10px] mt-1 ${m.isAdmin ? "text-primary-foreground/60" : "text-muted-foreground"}`}>
                              {new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                            </p>
                          </div>
                        </div>
                      ))}
                      <div ref={chatBottomRef} />
                    </div>

                    {/* Input */}
                    <div className="flex items-center gap-3 px-4 py-3 border-t border-border/50 shrink-0">
                      <Input
                        value={chatInput}
                        onChange={e => { setChatInput(e.target.value); if (selectedRoom) chatSendTyping(selectedRoom.id); }}
                        onKeyDown={e => e.key === "Enter" && !e.shiftKey && handleAdminSend()}
                        placeholder="Reply to customer..."
                        className="rounded-xl h-10 text-sm"
                        data-testid="input-admin-chat"
                      />
                      <Button
                        size="icon"
                        onClick={handleAdminSend}
                        disabled={!chatInput.trim() || !chatConnected}
                        className="rounded-xl h-10 w-10 shrink-0"
                        data-testid="button-admin-chat-send"
                      >
                        <Send className="w-4 h-4" />
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

        </main>
      </div>
    </div>
  );
}
