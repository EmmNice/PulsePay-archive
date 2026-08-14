import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import React, { useState, useEffect, useRef, Component } from "react";
import type { ReactNode } from "react";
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
  SlidersHorizontal, Megaphone, ClipboardList, ToggleLeft, ToggleRight, Trash2, Eye,
  BarChart3, DollarSign, Activity, TrendingDown, Loader2,
  Bell, SendHorizonal, Users2, Info, AlertTriangle, FileDown, CheckSquare, XSquare,
  Link2, Copy, KeyRound, ShieldAlert, AlertOctagon, Database, FileText,
} from "lucide-react";
import { ComplianceTab, TxMonitorTab, DocVaultTab, StrReportTab } from "@/components/admin/ComplianceTabs";
import {
  AreaChart, Area, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
} from "recharts";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/use-auth";
import { useAdminInactivityLogout } from "@/hooks/use-admin-lock";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { useChat, type ChatMessage, type ChatRoom } from "@/hooks/use-chat";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConfirmDialog } from "@/components/ds/ConfirmDialog";

type AdminTab = "overview" | "users" | "transactions" | "support" | "chat" | "admin-members" | "controls" | "cards" | "banners" | "notifications" | "audit" | "revenue" | "security" | "kyc" | "disputes" | "guest-chat" | "audit-log" | "pricing" | "compliance" | "tx-monitor" | "doc-vault" | "str-report";
type SupportFilter = "all" | "open" | "resolved";

class TabErrorBoundary extends Component<{ label: string; children: ReactNode }, { error: Error | null }> {
  constructor(props: { label: string; children: ReactNode }) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div className="flex flex-col items-center justify-center py-20 gap-3 text-center">
          <div className="w-12 h-12 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center text-red-500 text-xl font-bold">!</div>
          <p className="font-semibold text-base">Failed to load {this.props.label}</p>
          <p className="text-sm text-muted-foreground max-w-xs">{this.state.error.message || "An unexpected error occurred in this section."}</p>
          <button onClick={() => this.setState({ error: null })} className="mt-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 transition-opacity">Retry</button>
        </div>
      );
    }
    return this.props.children;
  }
}
type SupportSubTab = "public" | "live-chat";
type ChatTicketFilter = "all" | "open" | "pending" | "resolved" | "reopened";

function StatCard({ icon: Icon, label, value, color, sub, trend }: { icon: any; label: string; value: string | number; color: string; sub?: string; trend?: "up" | "down" | "neutral" }) {
  return (
    <div className="group bg-card border border-border/60 rounded-2xl p-5 hover:border-border hover:shadow-sm transition-all duration-200 select-none">
      <div className="flex items-start justify-between mb-4">
        <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${color} shadow-sm`}>
          <Icon className="w-4 h-4 text-white" />
        </div>
        {trend && (
          <span className={["text-micro font-semibold px-2 py-0.5 rounded-full", trend === "up" ? "bg-emerald-500/10 text-emerald-600" : trend === "down" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"].join(" ")}>
            {trend === "up" ? "↑" : trend === "down" ? "↓" : "—"} Live
          </span>
        )}
      </div>
      <p className="text-xs font-medium text-muted-foreground mb-1">{label}</p>
      <p className="text-2xl font-bold text-foreground tracking-tight leading-none">{value}</p>
      {sub && <p className="text-caption text-muted-foreground mt-2">{sub}</p>}
    </div>
  );
}

// ── Admin Profile Settings Panel ─────────────────────────────────────────────
function AdminProfilePanel({ user }: { user: any }) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [firstName, setFirstName] = useState(user?.firstName || "");
  const [lastName, setLastName] = useState(user?.lastName || "");
  const [phone, setPhone] = useState(user?.phone || "");
  const [saving, setSaving] = useState(false);

  const roleLabel = user?.isSuperAdmin ? "Super Admin" : user?.isFinanceAdmin ? "Finance Admin" : user?.isSupportAdmin ? "Support Admin" : user?.isCardAdmin ? "Card Admin" : "Admin";
  const initials = ((user?.firstName?.[0] || "") + (user?.lastName?.[0] || "") || user?.email?.[0] || "?").toUpperCase();
  const fullName = [user?.firstName, user?.lastName].filter(Boolean).join(" ") || "—";

  const handleSave = async () => {
    if (!firstName.trim()) { toast({ title: "First name is required", variant: "destructive" }); return; }
    setSaving(true);
    try {
      const r = await apiRequest("PATCH", "/api/auth/profile", { firstName: firstName.trim(), lastName: lastName.trim(), phone: phone.trim() || undefined });
      if (!r.ok) { const e = await r.json(); throw new Error(e.message); }
      toast({ title: "Profile updated" });
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      setEditing(false);
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally { setSaving(false); }
  };

  return (
    <div className="bg-card border border-border rounded-2xl overflow-hidden shadow-sm" data-testid="admin-profile-panel">
      {/* Header row */}
      <div className="px-5 py-4 flex items-center gap-3 border-b border-border">
        <div className="w-10 h-10 rounded-full bg-primary flex items-center justify-center text-primary-foreground font-bold text-sm shrink-0">
          {initials}
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-foreground text-sm leading-tight">{fullName}</p>
          <p className="text-xs text-muted-foreground truncate">{user?.email}</p>
        </div>
        <span className="shrink-0 text-caption font-semibold px-2.5 py-1 rounded-full bg-primary/10 text-primary border border-primary/20">
          {roleLabel}
        </span>
        <button
          onClick={() => { setEditing(v => !v); setFirstName(user?.firstName || ""); setLastName(user?.lastName || ""); setPhone(user?.phone || ""); }}
          className="shrink-0 ml-1 text-xs font-medium text-muted-foreground hover:text-foreground underline underline-offset-2 transition-colors"
          data-testid="btn-toggle-edit-profile"
        >
          {editing ? "Cancel" : "Edit"}
        </button>
      </div>

      {/* Inline edit form — only visible when editing */}
      {editing && (
        <div className="px-5 py-4 space-y-3 bg-muted/40">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">First Name</label>
              <input
                value={firstName}
                onChange={e => setFirstName(e.target.value)}
                placeholder="First name"
                className="w-full px-3 py-2 rounded-lg border border-border bg-background text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:border-ring"
                data-testid="input-admin-firstname"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">Last Name</label>
              <input
                value={lastName}
                onChange={e => setLastName(e.target.value)}
                placeholder="Last name"
                className="w-full px-3 py-2 rounded-lg border border-border bg-background text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:border-ring"
                data-testid="input-admin-lastname"
              />
            </div>
            <div className="col-span-2 space-y-1">
              <label className="text-xs font-medium text-muted-foreground">Phone (optional)</label>
              <input
                value={phone}
                onChange={e => setPhone(e.target.value)}
                placeholder="+2348012345678"
                className="w-full px-3 py-2 rounded-lg border border-border bg-background text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:border-ring"
                data-testid="input-admin-phone"
              />
            </div>
          </div>
          <button
            onClick={handleSave}
            disabled={saving}
            className="flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-white text-sm font-semibold hover:bg-primary/90 disabled:opacity-50 transition-colors"
            data-testid="btn-save-admin-profile"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserCheck className="w-3.5 h-3.5" />}
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      )}
    </div>
  );
}

// ── Gateway Inflow Tracking Panel ────────────────────────────────────────────
function GatewayInflowPanel() {
  const [days, setDays] = useState(30);
  const { data, isLoading, refetch } = useQuery<any>({
    queryKey: ["/api/admin/gateway/inflows", days],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/gateway/inflows?days=${days}`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load");
      return r.json();
    },
  });

  return (
    <div className="bg-card border border-border/60 rounded-2xl overflow-hidden" data-testid="gateway-inflow-panel">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3 flex-wrap">
        <ArrowDownLeft className="w-4 h-4 text-green-500" />
        <h3 className="font-bold text-sm">Gateway Inflow Tracking</h3>
        <div className="flex gap-1.5 ml-auto">
          {[7, 30, 90].map(d => (
            <button key={d} onClick={() => { setDays(d); setTimeout(refetch, 50); }}
              className={`px-2.5 py-1 rounded-lg text-micro font-semibold border transition-colors ${days === d ? "bg-primary text-primary-foreground border-primary" : "bg-background border-border hover:bg-muted"}`}
              data-testid={`inflow-days-${d}`}
            >{d}d</button>
          ))}
        </div>
      </div>
      {isLoading ? (
        <div className="p-4 space-y-2">{[1,2,3].map(i => <Skeleton key={i} className="h-12 rounded-xl" />)}</div>
      ) : data ? (
        <>
          <div className="grid grid-cols-3 gap-3 p-4">
            {[
              { label: "Total Inflow", value: `₦${(data.summary.total / 1000).toFixed(1)}k`, color: "text-green-600" },
              { label: "Transactions", value: data.summary.count.toLocaleString(), color: "text-blue-600" },
              { label: "Unique Users", value: data.summary.uniqueUsers.toLocaleString(), color: "text-purple-600" },
            ].map(({ label, value, color }) => (
              <div key={label} className="bg-muted/40 rounded-xl p-3 text-center">
                <p className={`text-lg font-bold ${color}`}>{value}</p>
                <p className="text-micro text-muted-foreground mt-0.5">{label}</p>
              </div>
            ))}
          </div>
          {data.inflows.length > 0 && (
            <div className="px-4 pb-4">
              <div className="rounded-xl border border-border/40 overflow-hidden">
                <div className="divide-y divide-border/40 max-h-60 overflow-y-auto">
                  {data.inflows.slice(0, 20).map((t: any) => (
                    <div key={t.id} className="flex items-center gap-3 px-4 py-2.5" data-testid={`inflow-row-${t.id}`}>
                      <div className="w-7 h-7 rounded-lg bg-green-100 flex items-center justify-center shrink-0">
                        <ArrowDownLeft className="w-3.5 h-3.5 text-green-600" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium truncate">{t.note || t.type}</p>
                        <p className="text-micro text-muted-foreground">{t.createdAt ? format(new Date(t.createdAt), "MMM d, HH:mm") : ""} · User {t.userId}</p>
                      </div>
                      <span className="text-xs font-bold text-green-600 shrink-0">+₦{parseFloat(t.amount).toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

// ── Float Monitor Panel (Super Admin) ────────────────────────────────────────
function FloatMonitorPanel() {
  const { toast } = useToast();
  const { data, isLoading, refetch } = useQuery<any>({
    queryKey: ["/api/admin/provider-float"],
    staleTime: 60_000,
  });
  const [threshold, setThreshold] = React.useState("1000");
  const [saving, setSaving] = React.useState(false);

  const handleSaveThreshold = async () => {
    setSaving(true);
    try {
      const r = await apiRequest("PATCH", "/api/admin/float-threshold", { threshold: parseFloat(threshold) });
      if (!r.ok) { const e = await r.json(); throw new Error(e.message); }
      toast({ title: "Threshold saved", description: `Alert will trigger when float drops below $${threshold}` });
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally { setSaving(false); }
  };

  const isLow = data && parseFloat(threshold) > 0 && data.totalUSD < parseFloat(threshold);

  return (
    <div className={`bg-card border rounded-2xl overflow-hidden ${isLow ? "border-red-300 dark:border-red-700" : "border-border/60"}`} data-testid="float-monitor-panel">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
        <Wallet className="w-4 h-4 text-blue-500" />
        <h3 className="font-bold text-sm">Provider Float Monitor</h3>
        {isLow && (
          <span className="text-micro px-2 py-0.5 bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 rounded-full font-bold animate-pulse ml-1">
            ⚠ LOW BALANCE
          </span>
        )}
        <span className="text-micro px-2 py-0.5 bg-blue-100 text-blue-700 rounded-full font-semibold ml-auto">Super Admin</span>
        <button onClick={() => refetch()} className="p-1 hover:bg-muted rounded-lg transition-colors" title="Refresh" data-testid="btn-float-refresh">
          <RefreshCw className="w-3.5 h-3.5 text-muted-foreground" />
        </button>
      </div>
      {isLoading ? (
        <div className="p-4 space-y-2">{[1,2,3].map(i => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
      ) : data ? (
        <div className="p-4 space-y-3">
          {isLow && (
            <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-3">
              <p className="text-sm font-bold text-red-700 dark:text-red-400">🚨 Float below alert threshold!</p>
              <p className="text-xs text-red-600 dark:text-red-500 mt-0.5">
                Current: ${data.totalUSD.toFixed(2)} · Threshold: ${threshold} · Shortfall: ${(parseFloat(threshold) - data.totalUSD).toFixed(2)}
              </p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            {[
              { label: "Total NGN Balances", value: `₦${(data.totalNGN / 1000).toFixed(2)}k`, color: "text-foreground", bg: "bg-muted/40" },
              { label: "Total USD (Provider Float)", value: `$${data.totalUSD.toFixed(2)}`, color: isLow ? "text-red-600" : "text-blue-600", bg: isLow ? "bg-red-50 dark:bg-red-900/10" : "bg-blue-50 dark:bg-blue-900/10" },
              { label: "30-Day Inflows", value: `₦${(data.totalInflows30d / 1000).toFixed(1)}k`, color: "text-green-600", bg: "bg-green-50 dark:bg-green-900/10" },
              { label: "30-Day Outflows", value: `₦${(data.totalOutflows30d / 1000).toFixed(1)}k`, color: "text-red-600", bg: "bg-red-50 dark:bg-red-900/10" },
              { label: "Net Flow (30d)", value: `${data.netFlow30d >= 0 ? "+" : ""}₦${(data.netFlow30d / 1000).toFixed(1)}k`, color: data.netFlow30d >= 0 ? "text-green-600" : "text-red-600", bg: "bg-muted/40" },
              { label: "Card Fees (30d)", value: `₦${(data.cardFees30d / 1000).toFixed(2)}k`, color: "text-amber-600", bg: "bg-amber-50 dark:bg-amber-900/10" },
            ].map(({ label, value, color, bg }) => (
              <div key={label} className={`${bg} rounded-xl p-3`}>
                <p className={`text-base font-bold ${color}`}>{value}</p>
                <p className="text-micro text-muted-foreground mt-0.5">{label}</p>
              </div>
            ))}
          </div>
          {/* Alert threshold configuration */}
          <div className="border border-border/50 rounded-xl p-3 space-y-2">
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Alert Threshold (USD)</p>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground font-semibold">$</span>
                <input
                  type="number"
                  value={threshold}
                  onChange={e => setThreshold(e.target.value)}
                  className="w-full pl-7 pr-3 py-2 text-sm bg-background border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary"
                  placeholder="1000"
                  data-testid="input-float-threshold"
                />
              </div>
              <Button size="sm" onClick={handleSaveThreshold} disabled={saving} className="rounded-lg text-xs px-4" data-testid="btn-save-float-threshold">
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
            <p className="text-micro text-muted-foreground">Alerts sent every 4 hours when float is below this amount</p>
          </div>
          <p className="text-micro text-muted-foreground text-right">
            {data.walletCount} wallets · as of {data.timestamp ? format(new Date(data.timestamp), "HH:mm:ss") : "—"}
          </p>
        </div>
      ) : null}
    </div>
  );
}

// ── Reconciliation Panel (Super Admin) ───────────────────────────────────────
function ReconciliationPanel() {
  const { data: reports = [], isLoading, refetch } = useQuery<any[]>({
    queryKey: ["/api/admin/reconciliation"],
    staleTime: 60_000,
  });

  const statusColor = (s: string) => {
    if (s === "ok") return "text-green-600 bg-green-50 dark:bg-green-900/20 dark:text-green-400";
    if (s === "discrepancy") return "text-red-600 bg-red-50 dark:bg-red-900/20 dark:text-red-400";
    return "text-yellow-600 bg-yellow-50 dark:bg-yellow-900/20 dark:text-yellow-400";
  };

  return (
    <div className="bg-card border border-border/60 rounded-2xl overflow-hidden" data-testid="reconciliation-panel">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
        <CheckSquare className="w-4 h-4 text-purple-500" />
        <h3 className="font-bold text-sm">Ledger Reconciliation Reports</h3>
        <span className="text-micro px-2 py-0.5 bg-purple-100 text-purple-700 rounded-full font-semibold ml-auto">Super Admin</span>
        <button onClick={() => refetch()} className="p-1 hover:bg-muted rounded-lg transition-colors" title="Refresh" data-testid="btn-reconcile-refresh">
          <RefreshCw className="w-3.5 h-3.5 text-muted-foreground" />
        </button>
      </div>
      <div className="p-4">
        {isLoading ? (
          <div className="space-y-2">{[1,2,3].map(i => <Skeleton key={i} className="h-14 rounded-xl" />)}</div>
        ) : reports.length === 0 ? (
          <div className="text-center py-8">
            <CheckSquare className="w-10 h-10 mx-auto mb-2 text-muted-foreground/30" />
            <p className="text-sm text-muted-foreground">No reports yet — runs daily at 23:59.</p>
          </div>
        ) : (
          <div className="space-y-2">
            {reports.map((r: any) => (
              <div key={r.id} className="flex items-start gap-3 p-3 bg-muted/30 rounded-xl" data-testid={`reconcile-report-${r.id}`}>
                <div className={`mt-0.5 text-micro px-2 py-0.5 rounded-full font-bold whitespace-nowrap ${statusColor(r.status)}`}>
                  {r.status.toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold">
                    {r.periodStart ? format(new Date(r.periodStart), "d MMM yyyy") : r.runDate ? format(new Date(r.runDate), "d MMM yyyy") : "—"}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {r.totalWebhookEvents} webhooks · {r.totalDbTransactions} DB txns ·{" "}
                    {r.discrepancyCount > 0 ? (
                      <span className="text-red-500 font-semibold">{r.discrepancyCount} mismatches</span>
                    ) : (
                      <span className="text-green-600">Clean ✓</span>
                    )}
                  </p>
                  {r.notes && <p className="text-micro text-muted-foreground mt-0.5 truncate">{r.notes}</p>}
                </div>
                <div className="text-right shrink-0">
                  <p className="text-xs font-semibold">₦{parseFloat(r.totalInflowWallet || "0").toLocaleString()}</p>
                  <p className="text-micro text-muted-foreground">wallet credits</p>
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="text-micro text-muted-foreground mt-3 text-center">Compares gateway webhook events vs wallet transactions · daily cron at 23:59</p>
      </div>
    </div>
  );
}

// ── Velocity Limits Panel (Super Admin) ──────────────────────────────────────
function VelocityLimitsPanel() {
  const { toast } = useToast();
  const { data: velLimits = [], isLoading: velLoading, refetch: velRefetch } = useQuery<any[]>({
    queryKey: ["/api/admin/velocity"],
  });
  const velMutation = useMutation({
    mutationFn: async ({ key, value }: { key: string; value: string }) => {
      const r = await apiRequest("PATCH", "/api/admin/velocity", { key, value });
      if (!r.ok) { const e = await r.json(); throw new Error(e.message); }
      return r.json();
    },
    onSuccess: () => { velRefetch(); toast({ title: "Velocity limit updated" }); },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const labelMap: Record<string, { label: string; hint: string }> = {
    max_daily_transfer_ngn: { label: "Max Daily Transfer (₦)", hint: "Total outgoing per user per day" },
    max_single_transfer_ngn: { label: "Max Single Transfer (₦)", hint: "Ceiling for a single send" },
    min_transfer_ngn: { label: "Min Transfer (₦)", hint: "Minimum allowed transfer amount" },
    max_add_funds_daily_ngn: { label: "Max Daily Add Funds (₦)", hint: "Max top-up per user per day" },
  };

  return (
    <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
        <SlidersHorizontal className="w-4 h-4 text-amber-500" />
        <h3 className="font-bold text-sm">Velocity Limits</h3>
        <span className="text-micro px-2 py-0.5 bg-amber-100 text-amber-700 rounded-full font-semibold ml-auto">Super Admin</span>
      </div>
      <div className="p-4 space-y-3">
        {velLoading ? (
          <div className="space-y-2">{[1, 2, 3, 4].map(i => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
        ) : velLimits.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">No velocity-limit controls found. Ensure bank_controls table has keys: max_daily_transfer_ngn, max_single_transfer_ngn, min_transfer_ngn, max_add_funds_daily_ngn.</p>
        ) : (
          velLimits.map((ctrl: any) => {
            const info = labelMap[ctrl.key] ?? { label: ctrl.key, hint: "" };
            return (
              <div key={ctrl.key} className="flex items-center gap-4 bg-muted/30 rounded-xl px-4 py-3" data-testid={`vel-limit-${ctrl.key}`}>
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-sm">{info.label}</p>
                  <p className="text-xs text-muted-foreground">{info.hint}</p>
                  {ctrl.updatedAt && <p className="text-micro text-muted-foreground">Updated {format(new Date(ctrl.updatedAt), "MMM d, yyyy HH:mm")}</p>}
                </div>
                <input
                  type="number"
                  defaultValue={ctrl.value}
                  min={0}
                  step={1000}
                  onBlur={(e) => { if (e.target.value !== ctrl.value && parseFloat(e.target.value) > 0) velMutation.mutate({ key: ctrl.key, value: e.target.value }); }}
                  className="w-32 border border-border rounded-lg px-3 py-1.5 text-sm bg-background text-center font-mono shrink-0"
                  data-testid={`input-vel-${ctrl.key}`}
                />
              </div>
            );
          })
        )}
      </div>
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
    <span className={`text-micro px-2 py-0.5 rounded-full font-semibold uppercase tracking-wide ${map[status] || "bg-muted text-muted-foreground"}`}>
      {status}
    </span>
  );
}

// ── Image utilities ───────────────────────────────────────────────────────────
function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("FileReader failed"));
    reader.readAsDataURL(file);
  });
}

async function compressImageToBase64(file: File, maxWidth = 1400, quality = 0.85): Promise<string> {
  // Try canvas compression; fall back to raw FileReader if anything goes wrong
  try {
    return await new Promise<string>((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        try {
          const ratio = Math.min(1, maxWidth / img.width);
          const w = Math.max(1, Math.round(img.width * ratio));
          const h = Math.max(1, Math.round(img.height * ratio));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) { URL.revokeObjectURL(url); reject(new Error("no-ctx")); return; }
          ctx.drawImage(img, 0, 0, w, h);
          URL.revokeObjectURL(url);
          resolve(canvas.toDataURL("image/jpeg", quality));
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(e);
        }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("img-load")); };
      img.src = url;
    });
  } catch {
    // Canvas failed (sandbox, CORS, etc.) — read raw bytes instead
    return readFileAsDataURL(file);
  }
}

// ── Banners Tab Component ─────────────────────────────────────────────────────
function BannersTab({ banners, bannersLoading, newBanner, setNewBanner, createBannerMutation, activateBannerMutation, deactivateBannersMutation, deleteBannerMutation }: {
  banners: any[] | undefined;
  bannersLoading: boolean;
  newBanner: any;
  setNewBanner: (v: any) => void;
  createBannerMutation: any;
  activateBannerMutation: any;
  deactivateBannersMutation: any;
  deleteBannerMutation: any;
}) {
  const { toast } = useToast();
  const [compressing, setCompressing] = useState(false);

  const processFile = async (file: File) => {
    setCompressing(true);
    try {
      const base64 = await compressImageToBase64(file);
      setNewBanner({ ...newBanner, imageUrl: base64, previewUrl: base64 });
    } catch (err) {
      console.error("Banner image error:", err);
      toast({ title: "Could not load this image", description: "Try saving it to your device first, then upload.", variant: "destructive" });
    } finally {
      setCompressing(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) await processFile(file);
    e.target.value = "";
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) await processFile(file);
  };

  return (
    <div className="space-y-5 max-w-2xl">
      <div>
        <h2 className="text-lg font-bold text-foreground">Marketing Banners</h2>
        <p className="text-sm text-muted-foreground">Upload promo images shown to all users on the dashboard.</p>
      </div>

      {/* Upload form */}
      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4">
        <h3 className="font-semibold">Upload New Banner</h3>

        {/* Image area */}
        {newBanner.previewUrl ? (
          <div className="relative rounded-xl overflow-hidden border border-border/40">
            <img src={newBanner.previewUrl} alt="Banner preview" className="w-full object-cover" style={{ maxHeight: 200 }} />
            <button
              onClick={() => setNewBanner({ ...newBanner, imageUrl: "", previewUrl: "" })}
              className="absolute top-2 right-2 w-7 h-7 bg-black/60 hover:bg-black/80 text-white rounded-full flex items-center justify-center transition-colors"
              data-testid="button-remove-banner-image"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : compressing ? (
          <div className="border-2 border-dashed border-border/60 rounded-xl p-10 text-center">
            <Loader2 className="w-8 h-8 animate-spin text-primary mx-auto mb-2" />
            <p className="text-sm text-muted-foreground font-medium">Compressing image…</p>
          </div>
        ) : (
          <label
            htmlFor="banner-file-input"
            className="block border-2 border-dashed border-border/60 hover:border-primary/50 rounded-xl p-8 text-center cursor-pointer transition-colors"
            onDragOver={e => e.preventDefault()}
            onDrop={handleDrop}
            data-testid="banner-upload-zone"
          >
            <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto mb-3">
              <Megaphone className="w-6 h-6 text-primary" />
            </div>
            <p className="font-semibold text-sm text-foreground">Tap to choose a banner image</p>
            <p className="text-xs text-muted-foreground mt-1">JPG, PNG, WebP · any size</p>
            <span className="inline-block mt-3 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-semibold">
              Choose Image
            </span>
          </label>
        )}
        <input
          id="banner-file-input"
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleFileChange}
          data-testid="input-banner-file"
        />

        {/* Optional CTA */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-medium text-muted-foreground mb-1 block">Link Text <span className="font-normal opacity-60">(optional)</span></label>
            <Input value={newBanner.ctaText} onChange={e => setNewBanner((b: any) => ({ ...b, ctaText: e.target.value }))} placeholder="e.g. Learn More" data-testid="input-banner-cta" />
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground mb-1 block">Link URL <span className="font-normal opacity-60">(optional)</span></label>
            <Input value={newBanner.ctaUrl} onChange={e => setNewBanner((b: any) => ({ ...b, ctaUrl: e.target.value }))} placeholder="https://..." data-testid="input-banner-cta-url" />
          </div>
        </div>

        <Button
          onClick={() => {
            if (!newBanner.imageUrl) { toast({ title: "Upload an image first.", variant: "destructive" }); return; }
            createBannerMutation.mutate({ imageUrl: newBanner.imageUrl, ctaText: newBanner.ctaText, ctaUrl: newBanner.ctaUrl });
          }}
          disabled={!newBanner.previewUrl || createBannerMutation.isPending || compressing}
          className="w-full"
          data-testid="button-create-banner"
        >
          {createBannerMutation.isPending ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Uploading…</> : "Publish Banner"}
        </Button>
      </div>

      {/* Existing banners */}
      {bannersLoading ? (
        <div className="space-y-3">{[...Array(2)].map((_, i) => <Skeleton key={i} className="h-32 rounded-2xl" />)}</div>
      ) : (banners ?? []).length === 0 ? (
        <div className="text-center py-12 text-muted-foreground">
          <Megaphone className="w-10 h-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm">No banners yet. Upload one above.</p>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold text-sm text-muted-foreground">{banners!.length} banner{banners!.length !== 1 ? "s" : ""}</h3>
            <Button variant="outline" size="sm" onClick={() => deactivateBannersMutation.mutate()} disabled={deactivateBannersMutation.isPending} data-testid="button-deactivate-all">
              Hide All
            </Button>
          </div>
          {banners!.map((banner: any) => (
            <div key={banner.id} className={`bg-card border rounded-2xl overflow-hidden ${banner.isActive ? "border-green-400 ring-1 ring-green-400/30" : "border-border/60"}`} data-testid={`banner-row-${banner.id}`}>
              {/* Thumbnail */}
              {banner.imageUrl ? (
                <img src={banner.imageUrl} alt="Banner" className="w-full object-cover" style={{ maxHeight: 140, minHeight: 80 }} />
              ) : (
                <div className="h-20 flex items-center justify-center" style={{ backgroundColor: banner.bgColor || "#6366f1" }}>
                  <p className="text-white font-bold text-sm px-4 text-center">{banner.title}</p>
                </div>
              )}
              {/* Actions */}
              <div className="px-4 py-3 flex items-center justify-between bg-muted/30">
                <div className="flex items-center gap-2">
                  {banner.isActive ? (
                    <span className="text-xs font-bold text-green-600 bg-green-100 px-2 py-0.5 rounded-full">● LIVE</span>
                  ) : (
                    <span className="text-xs text-muted-foreground font-medium">Hidden</span>
                  )}
                  {banner.ctaUrl && <span className="text-micro text-muted-foreground truncate max-w-[120px]">{banner.ctaUrl}</span>}
                </div>
                <div className="flex gap-2">
                  {!banner.isActive && (
                    <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={() => activateBannerMutation.mutate(banner.id)} disabled={activateBannerMutation.isPending} data-testid={`button-activate-${banner.id}`}>
                      <Eye className="w-3 h-3" /> Show
                    </Button>
                  )}
                  <Button size="sm" variant="outline" className="h-7 text-xs text-destructive border-destructive/30 hover:bg-destructive/10" onClick={() => deleteBannerMutation.mutate(banner.id)} disabled={deleteBannerMutation.isPending} data-testid={`button-delete-banner-${banner.id}`}>
                    <Trash2 className="w-3 h-3" />
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── KYC Review Panel ──────────────────────────────────────────────────────────
function KycReviewPanel({ pendingKyc, onRefresh, isSuperAdmin }: { pendingKyc: any[]; onRefresh: () => void; isSuperAdmin: boolean }) {
  const { toast } = useToast();
  const [selected, setSelected] = React.useState<any | null>(null);
  const [rejectReason, setRejectReason] = React.useState("");
  const [docUrl, setDocUrl] = React.useState<string | null>(null);
  const [loadingDoc, setLoadingDoc] = React.useState(false);
  const [reviewing, setReviewing] = React.useState(false);

  const loadDoc = async (userId: string) => {
    setLoadingDoc(true);
    setDocUrl(null);
    try {
      const r = await apiRequest("GET", `/api/admin/kyc/docs/generate/${userId}`);
      if (!r.ok) throw new Error("Could not generate document link");
      const d = await r.json();
      setDocUrl(`${API_BASE}${d.url}`);
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally { setLoadingDoc(false); }
  };

  const handleSelect = (u: any) => {
    setSelected(u);
    setRejectReason("");
    setDocUrl(null);
    if (u.kycDocPath) loadDoc(u.id);
  };

  const handleReview = async (action: "APPROVE" | "REJECT") => {
    if (!selected) return;
    if (action === "REJECT" && !rejectReason.trim()) {
      toast({ title: "Rejection reason required", variant: "destructive" });
      return;
    }
    setReviewing(true);
    try {
      const r = await apiRequest("POST", "/api/admin/kyc/review", {
        userId: selected.id,
        action,
        reason: action === "REJECT" ? rejectReason.trim() : undefined,
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.message);
      toast({
        title: action === "APPROVE" ? "✅ KYC Approved" : "❌ KYC Rejected",
        description: action === "APPROVE"
          ? `${selected.firstName || selected.email} upgraded to Tier 3`
          : `Rejection sent to ${selected.firstName || selected.email}`,
      });
      setSelected(null);
      onRefresh();
    } catch (e: any) {
      toast({ title: "Review failed", description: e.message, variant: "destructive" });
    } finally { setReviewing(false); }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-foreground">KYC Document Review</h2>
          <p className="text-sm text-muted-foreground">
            Users awaiting Tier 3 address verification. Review uploaded documents and approve or reject.
          </p>
        </div>
        <button onClick={onRefresh} className="p-2 hover:bg-muted rounded-xl transition-colors mt-1" data-testid="btn-kyc-refresh">
          <RefreshCw className="w-4 h-4 text-muted-foreground" />
        </button>
      </div>

      {pendingKyc.length === 0 ? (
        <div className="text-center py-16 border border-dashed border-border/60 rounded-2xl">
          <CheckSquare className="w-12 h-12 mx-auto mb-3 text-green-500/60" />
          <p className="font-semibold text-muted-foreground">No pending reviews</p>
          <p className="text-xs text-muted-foreground mt-1">All KYC submissions have been reviewed.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* ── Left: Pending list ── */}
          <div className="space-y-2">
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide px-1">
              {pendingKyc.length} pending review{pendingKyc.length !== 1 ? "s" : ""}
            </p>
            {pendingKyc.map((u: any) => (
              <button
                key={u.id}
                onClick={() => handleSelect(u)}
                className={`w-full text-left p-4 rounded-2xl border transition-all ${selected?.id === u.id ? "border-primary bg-primary/5 shadow-sm" : "border-border/60 bg-card hover:border-primary/40"}`}
                data-testid={`kyc-pending-row-${u.id}`}
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center shrink-0">
                    <Shield className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold truncate">
                      {u.firstName || ""} {u.lastName || ""}
                      {!u.firstName && !u.lastName && <span className="text-muted-foreground">(No name)</span>}
                    </p>
                    <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                    <p className="text-micro text-muted-foreground mt-0.5">
                      Submitted {u.updatedAt ? format(new Date(u.updatedAt), "d MMM yyyy, h:mm a") : "—"}
                    </p>
                  </div>
                  <span className="text-micro px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 font-bold shrink-0">
                    PENDING
                  </span>
                </div>
              </button>
            ))}
          </div>

          {/* ── Right: Review panel ── */}
          <div className="space-y-3">
            {!selected ? (
              <div className="h-full min-h-[300px] flex flex-col items-center justify-center text-center p-8 border border-dashed border-border/60 rounded-2xl">
                <UserCheck className="w-10 h-10 text-muted-foreground/30 mb-2" />
                <p className="text-sm text-muted-foreground font-medium">Select a user to review</p>
                <p className="text-xs text-muted-foreground mt-1">View their document and approve or reject their Tier 3 application.</p>
              </div>
            ) : (
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                {/* Header */}
                <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center">
                    <UserCheck className="w-5 h-5 text-primary" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-bold text-sm">{selected.firstName} {selected.lastName}</p>
                    <p className="text-xs text-muted-foreground">{selected.email}</p>
                  </div>
                  <button onClick={() => setSelected(null)} className="p-1 rounded-lg hover:bg-muted text-muted-foreground">
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="p-4 space-y-4">
                  {/* User details */}
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    {[
                      { label: "User ID", value: selected.id },
                      { label: "KYC Tier", value: `Tier ${selected.kycTier}` },
                      { label: "KYC Status", value: selected.kycStatus || "—" },
                      { label: "Submitted", value: selected.updatedAt ? format(new Date(selected.updatedAt), "d MMM yyyy") : "—" },
                    ].map(({ label, value }) => (
                      <div key={label} className="bg-muted/40 rounded-lg p-2">
                        <p className="text-micro text-muted-foreground uppercase tracking-wide">{label}</p>
                        <p className="font-semibold mt-0.5 truncate">{value}</p>
                      </div>
                    ))}
                  </div>

                  {/* Document viewer */}
                  <div className="space-y-2">
                    <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Uploaded Document</p>
                    {!selected.kycDocPath ? (
                      <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-center">
                        <AlertTriangle className="w-6 h-6 text-amber-500 mx-auto mb-1" />
                        <p className="text-xs text-amber-700 dark:text-amber-400 font-medium">No document uploaded yet</p>
                        <p className="text-micro text-amber-600/80 dark:text-amber-500/80 mt-0.5">User submitted address but has not uploaded a document.</p>
                      </div>
                    ) : loadingDoc ? (
                      <div className="p-6 rounded-xl border border-border/50 flex items-center justify-center gap-2 text-muted-foreground">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span className="text-sm">Loading document...</span>
                      </div>
                    ) : docUrl ? (
                      <div className="space-y-2">
                        {/* Try to embed image/PDF inline */}
                        {(selected.kycDocPath.endsWith(".jpg") || selected.kycDocPath.endsWith(".jpeg") || selected.kycDocPath.endsWith(".png") || selected.kycDocPath.endsWith(".webp")) ? (
                          <img
                            src={docUrl}
                            alt="KYC Document"
                            className="w-full max-h-64 object-contain rounded-xl border border-border/50 bg-muted"
                            data-testid="kyc-doc-preview"
                          />
                        ) : (
                          <div className="p-4 rounded-xl border border-border/50 bg-muted/30 flex items-center gap-3">
                            <div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center">
                              <FileDown className="w-5 h-5 text-primary" />
                            </div>
                            <div>
                              <p className="text-sm font-medium">{selected.kycDocPath}</p>
                              <p className="text-xs text-muted-foreground">PDF or unsupported format</p>
                            </div>
                          </div>
                        )}
                        <a
                          href={docUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-1.5 text-xs text-primary font-semibold hover:underline"
                          data-testid="kyc-doc-open-link"
                        >
                          <Eye className="w-3 h-3" /> Open in new tab
                        </a>
                      </div>
                    ) : (
                      <button
                        onClick={() => loadDoc(selected.id)}
                        className="w-full p-4 rounded-xl border border-dashed border-border/60 hover:border-primary/50 transition-colors text-sm text-muted-foreground hover:text-foreground flex items-center justify-center gap-2"
                        data-testid="btn-load-kyc-doc"
                      >
                        <Eye className="w-4 h-4" /> Load Document
                      </button>
                    )}
                  </div>

                  {/* Approve / Reject actions */}
                  <div className="border-t border-border/50 pt-4 space-y-3">
                    <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Review Decision</p>
                    <Button
                      className="w-full bg-green-600 hover:bg-green-700 text-white rounded-xl h-10 font-semibold gap-2"
                      onClick={() => handleReview("APPROVE")}
                      disabled={reviewing}
                      data-testid="btn-kyc-approve"
                    >
                      {reviewing ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                      Approve — Upgrade to Tier 3
                    </Button>
                    <div className="space-y-2">
                      <input
                        type="text"
                        value={rejectReason}
                        onChange={e => setRejectReason(e.target.value)}
                        placeholder="Rejection reason (required to reject)..."
                        className="w-full px-3 py-2 text-sm rounded-xl border border-border bg-background focus:outline-none focus:ring-1 focus:ring-red-500"
                        data-testid="input-kyc-reject-reason"
                      />
                      <Button
                        variant="outline"
                        className="w-full rounded-xl h-10 border-red-300 text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 font-semibold gap-2"
                        onClick={() => handleReview("REJECT")}
                        disabled={reviewing || !rejectReason.trim()}
                        data-testid="btn-kyc-reject"
                      >
                        {reviewing ? <Loader2 className="w-4 h-4 animate-spin" /> : <XSquare className="w-4 h-4" />}
                        Reject Submission
                      </Button>
                    </div>
                    <p className="text-micro text-muted-foreground text-center">
                      Approved users are upgraded to Tier 3 and notified via email.
                      Rejected users receive your reason and can resubmit.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Admin helper: frontend action logger ────────────────────────────────────
async function logAdminAction(action: string, category: string, targetId?: string, details?: Record<string, unknown>) {
  try {
    await apiRequest("POST", "/api/admin/audit-log/client", { action, category, targetId, details });
  } catch (_) {} // silent — audit log failure should never block UI
}

// ── Landing Page Emails Panel (read-only notice board) ───────────────────────
// Non-logged-in visitors who message us from the landing page are delivered
// straight to the support@pulsepay.com.ng inbox — the team replies from there.
// This panel is just a heads-up list so admins know an email arrived and can
// attend to the person quickly. It is intentionally NOT a reply thread.
function GuestChatPanel() {
  const [threads, setThreads] = React.useState<any[]>([]);
  const [selected, setSelected] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try {
      const res = await apiRequest("GET", "/api/admin/guest-support");
      const d = await res.json();
      setThreads(d.threads || []);
    } catch (_) {}
  }, []);

  React.useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);

  const selectedThread = threads.find(t => t.sessionId === selected);
  const unreadTotal = threads.reduce((sum, t) => sum + (t.unreadCount || 0), 0);

  function openNotice(t: any) {
    setSelected(t.sessionId);
    if (t.unreadCount > 0) {
      apiRequest("PATCH", `/api/admin/guest-support/${t.sessionId}/read`)
        .then(() => { setThreads(prev => prev.map(x => x.sessionId === t.sessionId ? { ...x, unreadCount: 0 } : x)); })
        .catch(() => {});
    }
  }

  const fmtDate = (d: any) => d ? new Date(d).toLocaleString("en-NG", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "";

  return (
    <div className="space-y-4">
      {/* Info banner */}
      <div className="flex items-start gap-3 rounded-xl border border-primary/20 bg-primary/5 px-4 py-3">
        <Mail className="w-5 h-5 text-primary shrink-0 mt-0.5" />
        <div>
          <p className="text-sm font-bold text-foreground">Landing Page Emails</p>
          <p className="text-xs text-muted-foreground mt-0.5">
            Messages from visitors on the landing page are sent to <span className="font-semibold text-foreground">support@pulsepay.com.ng</span>.
            This is a heads-up list — <span className="font-semibold">reply directly from that inbox</span> to attend to the person.
          </p>
        </div>
      </div>

      <div className="flex gap-4 h-[65vh]">
        {/* Notice list */}
        <div className="w-72 shrink-0 border border-border rounded-xl bg-card overflow-y-auto">
          <div className="px-4 py-3 border-b border-border flex items-center justify-between">
            <h3 className="font-bold text-sm text-foreground">Inbox Alerts</h3>
            {unreadTotal > 0 && <span className="text-xs text-primary font-semibold">{unreadTotal} new</span>}
          </div>
          {threads.length === 0 && (
            <p className="text-xs text-muted-foreground p-4">No landing page emails yet.</p>
          )}
          {threads.map(t => (
            <button key={t.sessionId} onClick={() => openNotice(t)}
              className={`w-full text-left px-4 py-3 border-b border-border transition-all ${selected === t.sessionId ? "bg-primary/10 border-l-2 border-l-primary" : "hover:bg-accent"}`}>
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-bold text-foreground truncate">{t.guestEmail || t.guestName || "Visitor"}</p>
                {t.unreadCount > 0 && <span className="w-2 h-2 bg-red-500 rounded-full shrink-0" />}
              </div>
              <p className="text-micro text-muted-foreground mt-0.5 truncate">{t.lastMessage?.message?.slice(0,60)}…</p>
              <p className="text-micro text-muted-foreground/70 mt-0.5">{fmtDate(t.createdAt)}</p>
            </button>
          ))}
        </div>

        {/* Notice detail (read-only) */}
        <div className="flex-1 flex flex-col border border-border rounded-xl bg-card overflow-hidden">
          {!selectedThread ? (
            <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">Select an email alert to read it</div>
          ) : (
            <>
              <div className="px-5 py-4 border-b border-border bg-muted/30">
                <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide">From</p>
                <p className="font-bold text-sm text-foreground">{selectedThread.guestEmail || "Unknown sender"}</p>
                <p className="text-caption text-muted-foreground mt-0.5">{selectedThread.guestName} · {fmtDate(selectedThread.createdAt)}</p>
              </div>
              <div className="flex-1 overflow-y-auto p-5">
                <p className="text-sm text-foreground whitespace-pre-wrap leading-relaxed">
                  {(selectedThread.messages || []).find((m: any) => !m.isAdminReply)?.message || selectedThread.lastMessage?.message}
                </p>
              </div>
              <div className="px-5 py-3 border-t border-border bg-muted/20">
                {selectedThread.guestEmail ? (
                  <a href={`mailto:${selectedThread.guestEmail}?subject=Re: Your message to PulsePay`}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 transition-opacity">
                    <Mail className="w-3.5 h-3.5" /> Reply via email
                  </a>
                ) : (
                  <p className="text-xs text-muted-foreground">No email address provided — check the support@ inbox.</p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Audit Log Panel ───────────────────────────────────────────────────────────
function AuditLogPanel({ apiBase }: { apiBase: string }) {
  const [logs, setLogs] = React.useState<any[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [category, setCategory] = React.useState("ALL");

  React.useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        const res = await apiRequest("GET", "/api/admin/audit-log");
        const d = await res.json();
        setLogs(d.logs || []);
      } catch (_) {}
      setLoading(false);
    })();
  }, []);

  const categories = ["ALL","USERS","TRANSACTIONS","CONTROLS","SECURITY","CHAT","CARDS","NOTIFICATIONS","KYC"];
  const filtered = category === "ALL" ? logs : logs.filter(l => l.category === category);
  const categoryColors: Record<string,string> = {
    USERS: "bg-blue-100 text-blue-700", TRANSACTIONS: "bg-emerald-100 text-emerald-700",
    CONTROLS: "bg-amber-100 text-amber-700", SECURITY: "bg-red-100 text-red-700",
    CHAT: "bg-purple-100 text-purple-700", CARDS: "bg-primary/15 text-primary",
    NOTIFICATIONS: "bg-sky-100 text-sky-700", KYC: "bg-orange-100 text-orange-700",
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-foreground">Admin Audit Log</h2>
          <p className="text-xs text-muted-foreground">Every admin action is recorded and immutable.</p>
        </div>
        <div className="flex gap-1 flex-wrap">
          {categories.map(c => (
            <button key={c} onClick={() => setCategory(c)}
              className={`px-2 py-1 rounded-lg text-micro font-semibold border transition-all ${category === c ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:bg-accent"}`}>
              {c}
            </button>
          ))}
        </div>
      </div>
      {loading ? (
        <div className="py-12 text-center text-muted-foreground text-sm">Loading audit log…</div>
      ) : filtered.length === 0 ? (
        <div className="py-12 text-center text-muted-foreground text-sm">No audit entries yet.</div>
      ) : (
        <div className="border border-border/60 rounded-xl overflow-hidden bg-card shadow-e1">
          <table className="w-full text-xs">
            <thead className="bg-admin-muted/50">
              <tr>
                <th className="px-4 py-3 text-left text-muted-foreground font-semibold">Time</th>
                <th className="px-4 py-3 text-left text-muted-foreground font-semibold">Admin</th>
                <th className="px-4 py-3 text-left text-muted-foreground font-semibold">Role</th>
                <th className="px-4 py-3 text-left text-muted-foreground font-semibold">Action</th>
                <th className="px-4 py-3 text-left text-muted-foreground font-semibold">Category</th>
                <th className="px-4 py-3 text-left text-muted-foreground font-semibold">Target</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {filtered.map((log: any) => (
                <tr key={log.id} className="hover:bg-muted/30 transition-colors">
                  <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">{new Date(log.createdAt).toLocaleString("en-NG", {dateStyle:"short",timeStyle:"short"})}</td>
                  <td className="px-4 py-3 font-medium text-foreground truncate max-w-[120px]">{log.adminEmail?.split("@")[0]}</td>
                  <td className="px-4 py-3"><span className="px-2 py-0.5 rounded-full bg-primary/10 text-primary font-semibold text-micro">{log.adminRole}</span></td>
                  <td className="px-4 py-3 font-semibold text-foreground">{log.action.replace(/_/g," ")}</td>
                  <td className="px-4 py-3"><span className={`px-2 py-0.5 rounded-full text-micro font-semibold ${categoryColors[log.category] || "bg-muted text-muted-foreground"}`}>{log.category}</span></td>
                  <td className="px-4 py-3 text-muted-foreground truncate max-w-[100px]">{log.targetId || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}


export default function Admin() {
  const { user, isLoading: authLoading, logout } = useAuth();
  const { toast } = useToast();
  useAdminInactivityLogout();

  // Theme is fully controlled by the ThemeToggle in the admin header.
  // Admin defaults to light mode on first visit if no preference is saved.
  useEffect(() => {
    const saved = localStorage.getItem("pulsepay-theme");
    if (!saved) {
      localStorage.setItem("pulsepay-theme", "light");
      document.documentElement.classList.remove("dark");
    }
  }, []);

  // ── Admin session guard ─────────────────────────────────────────────────
  // We use the /api/admin/session endpoint instead of just useAuth because:
  //  1. useAuth uses OIDC which doesn't work on Railway (non-Replit env)
  //  2. /api/admin/session checks both the DB-level admin flag AND the OTP verified flag
  //  3. This correctly handles the Vercel→Railway cross-origin session cookie flow
  const [adminSessionState, setAdminSessionState] = React.useState<"checking" | "ok" | "redirect">("checking");
  React.useEffect(() => {
    let cancelled = false;
    const checkSession = async () => {
      try {
        // Pass userId as query param so the backend can verify via adminVerifiedMap
        // even if the session cookie doesn't carry across origins.
        const storedUserId = sessionStorage.getItem("adminUserId") || localStorage.getItem("adminUserId") || "";
        const sessionUrl = `https://pulsepay.com.ng/api/admin/session${storedUserId ? `?userId=${encodeURIComponent(storedUserId)}` : ""}`;
        const r = await fetch(sessionUrl, { credentials: "include" });
        const data = await r.json();
        if (cancelled) return;
        if (data.ok) {
          setAdminSessionState("ok");
        } else {
          setAdminSessionState("redirect");
        }
      } catch {
        if (!cancelled) setAdminSessionState("redirect");
      }
    };
    checkSession();
    return () => { cancelled = true; };
  }, []);

  // NOTE: All session guard checks have been moved BELOW all hook declarations.
  // Placing early returns here (before useState/useQuery below) would violate
  // React's Rules of Hooks — hooks must be called unconditionally on every render.

  const [tab, setTab] = useState<AdminTab>("overview");

  /**
   * Pending confirmation for a consequential admin action.
   *
   * These were previously native `window.confirm()` calls. For the refund
   * decisions in particular that was the wrong control: the amount could not be
   * emphasised, the dialog was OS-styled rather than product-styled, and the
   * default-focused button meant a stray Enter keypress could approve a credit
   * to a customer wallet.
   */
  const [confirmAction, setConfirmAction] = useState<
    | { kind: "flagRefund"; id: number }
    | { kind: "approveRefund"; id: number; amount: number }
    | { kind: "rejectRefund"; id: number }
    | { kind: "deleteNotification"; id: number; title: string; userId?: string }
    | { kind: "deleteTier"; id: number; label: string }
    | null
  >(null);
  const [search, setSearch] = useState("");
  const [adminMembersSearch, setAdminMembersSearch] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "super_admin" | "finance_admin" | "support_admin" | "card_admin">("admin");
  const [cardSupportUserId, setCardSupportUserId] = useState("");
  const [cardSupportUserInput, setCardSupportUserInput] = useState("");
  // Card compliance dashboard state
  const [cardSearchType, setCardSearchType] = useState<"userId" | "txId" | "rrn">("userId");
  const [cardSearchQuery, setCardSearchQuery] = useState("");
  const [cardSearchTriggered, setCardSearchTriggered] = useState("");
  const [cardSearchTypeTriggered, setCardSearchTypeTriggered] = useState<"userId" | "txId" | "rrn">("userId");
  const [showChargebackDialog, setShowChargebackDialog] = useState(false);
  const [chargebackTxId, setChargebackTxId] = useState<number | null>(null);
  const [chargebackCardId, setChargebackCardId] = useState("");
  const [chargebackUserId, setChargebackUserId] = useState("");
  const [chargebackRrn, setChargebackRrn] = useState("");
  const [chargebackReason, setChargebackReason] = useState("");
  const [showReversalConfirm, setShowReversalConfirm] = useState(false);
  const [reversalTxTarget, setReversalTxTarget] = useState<any | null>(null);
  const [reversalReason, setReversalReason] = useState("");
  const [cardDisputeFilter, setCardDisputeFilter] = useState("ALL");
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState("");
  const [inviteSuccess, setInviteSuccess] = useState("");
  const [supportFilter, setSupportFilter] = useState<SupportFilter>("all");
  const [supportSubTab, setSupportSubTab] = useState<SupportSubTab>("public");
  const [notifTarget, setNotifTarget] = useState<"all" | "user">("all");
  const [notifUserId, setNotifUserId] = useState("");
  const [notifTitle, setNotifTitle] = useState("");
  const [notifBody, setNotifBody] = useState("");
  const [notifType, setNotifType] = useState<"info" | "success" | "warning" | "alert">("info");
  const [notifUserSearch, setNotifUserSearch] = useState("");
  const [liveChatFilter, setLiveChatFilter] = useState<ChatTicketFilter>("all");
  const [expandedMsg, setExpandedMsg] = useState<number | null>(null);
  const [selectedUserForAdmin, setSelectedUserForAdmin] = useState<any | null>(null);
  const [showAdminConfirm, setShowAdminConfirm] = useState(false);
  const [adminAction, setAdminAction] = useState<"grant" | "revoke">("grant");
  const [searchResultUser, setSearchResultUser] = useState<any | null>(null);
  const isSuperAdmin = user?.isSuperAdmin === true;
  const isCardAdmin = user?.isCardAdmin === true;
  const SUPER_ADMIN_ID = "61070832";

  // ── In-admin navigation depth tracker ─────────────────────────
  const [historyDepth, setHistoryDepth] = useState(0);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const { data: stats, isLoading: statsLoading } = useQuery<{
    totalUsers: number; totalTransactions: number; totalVolume: string; totalSupportMessages: number;
  }>({ queryKey: ["/api/admin/stats"] });

  const { data: allUsers, isLoading: usersLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/users"],
    enabled: tab === "users" || tab === "overview" || tab === "admin-members",
  });

  const { data: allTxs, isLoading: txsLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/transactions"],
    enabled: tab === "transactions" || tab === "overview",
  });

  const { data: pendingTransfers } = useQuery<any[]>({
    queryKey: ["/api/admin/transfers/pending"],
    enabled: tab === "transactions",
    refetchInterval: tab === "transactions" ? 30000 : false,
  });

  const requeryTransferMut = useMutation({
    mutationFn: ({ id, forceReverse }: { id: number; forceReverse?: boolean }) =>
      apiRequest("POST", `/api/admin/transfers/${id}/requery`, { forceReverse }),
    onSuccess: async (res: any) => {
      const data = await res.json().catch(() => ({}));
      toast({ title: "Transfer checked", description: data?.message || "Done." });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transfers/pending"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/refunds/pending"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transactions"] });
    },
    onError: (e: any) => toast({ title: "Could not resolve", description: e.message, variant: "destructive" }),
  });

  const { data: pendingRefunds } = useQuery<any[]>({
    queryKey: ["/api/admin/refunds/pending"],
    enabled: tab === "transactions",
    refetchInterval: tab === "transactions" ? 30000 : false,
  });

  const refundDecisionMut = useMutation({
    mutationFn: ({ id, decision }: { id: number; decision: "approve" | "reject" }) =>
      apiRequest("POST", `/api/admin/transfers/${id}/${decision}-refund`, {}),
    onSuccess: async (res: any) => {
      const data = await res.json().catch(() => ({}));
      toast({ title: "Refund updated", description: data?.message || "Done." });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/refunds/pending"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transactions"] });
    },
    onError: (e: any) => toast({ title: "Could not update refund", description: e.message, variant: "destructive" }),
  });

  const { data: supportMsgs, isLoading: supportLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/support"],
    enabled: tab === "support",
  });

  const { data: controls, isLoading: controlsLoading, refetch: refetchControls } = useQuery<any[]>({
    queryKey: ["/api/admin/controls"],
    enabled: tab === "controls",
  });

  const { data: banners, isLoading: bannersLoading, refetch: refetchBanners } = useQuery<any[]>({
    queryKey: ["/api/admin/banners"],
    enabled: tab === "banners",
  });

  const { data: auditTrails, isLoading: auditLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/audit-trails"],
    enabled: tab === "audit",
  });

  const { data: cardSettingsData, isLoading: cardSettingsLoading, refetch: refetchCardSettings } = useQuery<any[]>({
    queryKey: ["/api/admin/card-settings"],
    enabled: tab === "cards" && isSuperAdmin,
  });

  const { data: cardTxsData, isLoading: cardTxsLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/card-transactions"],
    enabled: tab === "cards" && isSuperAdmin,
  });

  const { data: cardSupportCards, isLoading: cardSupportCardsLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/users", cardSupportUserId, "cards"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/users/${cardSupportUserId}/cards`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load user cards");
      return r.json();
    },
    enabled: tab === "cards" && !!cardSupportUserId,
  });

  const { data: cardSupportTxs, isLoading: cardSupportTxsLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/users", cardSupportUserId, "card-transactions"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/users/${cardSupportUserId}/card-transactions`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load user card transactions");
      return r.json();
    },
    enabled: tab === "cards" && !!cardSupportUserId,
  });

  // PCI DSS Card Compliance Search (by userId | txId | RRN)
  const { data: cardSearchResults, isLoading: cardSearchLoading, refetch: refetchCardSearch } = useQuery<{
    transactions: any[]; cards: any[]; disputes: any[];
  }>({
    queryKey: ["/api/admin/card-support/search", cardSearchTriggered, cardSearchTypeTriggered],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/card-support/search?q=${encodeURIComponent(cardSearchTriggered)}&type=${cardSearchTypeTriggered}`, { credentials: "include" });
      if (!r.ok) { const e = await r.json(); throw new Error(e.message || "Search failed"); }
      return r.json();
    },
    enabled: tab === "cards" && !!cardSearchTriggered,
  });

  // Card disputes list
  const { data: cardDisputesData, isLoading: cardDisputesLoading, refetch: refetchDisputes } = useQuery<any[]>({
    queryKey: ["/api/admin/card-disputes", cardDisputeFilter],
    queryFn: async () => {
      const params = cardDisputeFilter !== "ALL" ? `?status=${cardDisputeFilter}` : "";
      const r = await fetch(`${API_BASE}/api/admin/card-disputes${params}`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load disputes");
      return r.json();
    },
    enabled: tab === "cards",
  });

  const initiateChargebackMutation = useMutation({
    mutationFn: (data: any) => apiRequest("POST", "/api/admin/card-disputes", data),
    onSuccess: () => {
      setShowChargebackDialog(false);
      setChargebackReason(""); setChargebackRrn(""); setChargebackTxId(null);
      refetchDisputes();
      refetchCardSearch();
      toast({ title: "Dispute initiated", description: "Chargeback dispute query has been logged." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to initiate dispute.", variant: "destructive" }),
  });

  const updateDisputeMutation = useMutation({
    mutationFn: ({ id, status, notes }: { id: number; status?: string; notes?: string }) =>
      apiRequest("PATCH", `/api/admin/card-disputes/${id}`, { status, notes }),
    onSuccess: () => { refetchDisputes(); toast({ title: "Dispute updated" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const cardReversalMutation = useMutation({
    mutationFn: ({ txId, reason }: { txId: number; reason: string }) =>
      apiRequest("POST", `/api/admin/card-transactions/${txId}/reverse`, { reason }),
    onSuccess: (_, { txId }) => {
      setShowReversalConfirm(false); setReversalTxTarget(null); setReversalReason("");
      refetchCardSearch();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "Reversal processed", description: "Wallet has been credited successfully." });
    },
    onError: (e: any) => toast({ title: "Reversal failed", description: e.message, variant: "destructive" }),
  });

  const cardSettingMutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: string }) =>
      apiRequest("PATCH", `/api/admin/card-settings/${key}`, { value }),
    onSuccess: () => { refetchCardSettings(); toast({ title: "Updated", description: "Card setting saved." }); },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed", variant: "destructive" }),
  });

  const purgeUsersMutation = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("DELETE", "/api/admin/users/bulk-delete", { deleteAllNonAdmin: true });
      if (!r.ok) { const e = await r.json(); throw new Error(e.message || "Failed to purge users"); }
      return r.json();
    },
    onSuccess: (data: any) => {
      setShowPurgeConfirm(false);
      setPurgeSubmitted(false);
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({
        title: "Users purged",
        description: `Deleted ${data.deleted} non-admin user(s).${data.skippedAdmins?.length ? ` Skipped ${data.skippedAdmins.length} admin(s).` : ""}`,
      });
    },
    onError: (e: any) => {
      setShowPurgeConfirm(false);
      setPurgeSubmitted(false);
      toast({ title: "Purge failed", description: e.message || "Could not delete users", variant: "destructive" });
    },
  });

  const { data: revenueAnalytics, isLoading: revenueLoading } = useQuery<{
    daily: Array<{ date: string; volume: number; count: number }>;
    services: Array<{ name: string; volume: number }>;
    summary: { totalVolume: number; totalCount: number; totalRevenue: number; avgTransaction: number };
  }>({
    queryKey: ["/api/admin/revenue/analytics"],
    enabled: tab === "revenue",
    staleTime: 5 * 60 * 1000,
  });

  const { data: securityEventsData, isLoading: securityEventsLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/security-events"],
    enabled: tab === "security",
    staleTime: 30 * 1000,
    refetchInterval: tab === "security" ? 30000 : false,
  });

  const [verifyResult, setVerifyResult] = useState<any>(null);
  const [verifyLoading, setVerifyLoading] = useState(false);

  // ── Temporary Invite Links ──────────────────────────────────────────────
  const [inviteName, setInviteName] = useState("");
  const [inviteHours, setInviteHours] = useState("4");
  const [generatedUrl, setGeneratedUrl] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  const { data: tempInvites, refetch: refetchTempInvites } = useQuery<any[]>({
    queryKey: ["/api/admin/temporary-invites"],
    enabled: tab === "security" && isSuperAdmin,
    staleTime: 30 * 1000,
  });

  const generateTempInviteMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/temporary-invites", { recipientName: inviteName.trim(), hours: parseInt(inviteHours) }).then(r => r.json()),
    onSuccess: (data: any) => {
      setGeneratedUrl(data.url);
      setInviteName("");
      refetchTempInvites();
      toast({ title: "Invite link created", description: `Link for ${data.recipientName} is ready.`, variant: "success" });
    },
    onError: (e: any) => toast({ title: "Failed to generate", description: e.message, variant: "destructive" }),
  });

  const revokeTempInviteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/admin/temporary-invites/${id}`),
    onSuccess: () => { refetchTempInvites(); toast({ title: "Invite revoked", variant: "success" }); },
    onError: (e: any) => toast({ title: "Failed to revoke", description: e.message, variant: "destructive" }),
  });

  const copyInviteUrl = () => {
    if (!generatedUrl) return;
    navigator.clipboard.writeText(generatedUrl).then(() => {
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 2000);
    });
  };

  const runVerification = async () => {
    setVerifyLoading(true);
    try {
      const res = await apiRequest("GET", "/api/admin/security/verify");
      const data = await res.json();
      setVerifyResult(data);
    } catch (e: any) {
      toast({ title: "Verification failed", description: e.message, variant: "destructive" });
    } finally {
      setVerifyLoading(false);
    }
  };

  const [auditSuiteResult, setAuditSuiteResult] = useState<any>(null);
  const [auditSuiteRunning, setAuditSuiteRunning] = useState(false);

  const runAuditSuite = async () => {
    setAuditSuiteRunning(true);
    try {
      const res = await apiRequest("GET", "/api/admin/security/audit");
      const data = await res.json();
      setAuditSuiteResult(data);
    } catch (e: any) {
      toast({ title: "Audit failed", description: e.message, variant: "destructive" });
    } finally {
      setAuditSuiteRunning(false);
    }
  };

  const [newBanner, setNewBanner] = useState({ title: "", message: "", bgColor: "#6366f1", textColor: "#ffffff", imageUrl: "", ctaText: "", ctaUrl: "", previewUrl: "" });
  const [kycOverrideUserId, setKycOverrideUserId] = useState<string | null>(null);

  const controlMutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: string }) =>
      apiRequest("PATCH", `/api/admin/controls/${key}`, { value }),
    onSuccess: () => { refetchControls(); toast({ title: "Updated", description: "Control updated." }); },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed", variant: "destructive" }),
  });

  /**
   * Banner mutations refresh BOTH the admin list and the customer-facing
   * active-banner query.
   *
   * These previously only called refetchBanners(), which refreshes
   * ["/api/admin/banners"]. Nothing invalidated
   * ["/api/marketing/active-banners"], so an admin who published, activated or
   * deleted a banner kept seeing the old one on their own customer dashboard
   * until that query's stale window expired — making it look as though the
   * change had not applied.
   */
  const refreshBanners = () => {
    refetchBanners();
    queryClient.invalidateQueries({ queryKey: ["/api/marketing/active-banners"] });
    queryClient.invalidateQueries({ queryKey: ["/api/marketing/active-banner"] });
  };

  const createBannerMutation = useMutation({
    mutationFn: (data: any) => apiRequest("POST", "/api/admin/banners", data),
    onSuccess: () => { refreshBanners(); setNewBanner({ title: "", message: "", bgColor: "#6366f1", textColor: "#ffffff", imageUrl: "", ctaText: "", ctaUrl: "", previewUrl: "" }); toast({ title: "Banner created" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed", variant: "destructive" }),
  });

  const activateBannerMutation = useMutation({
    mutationFn: (id: number) => apiRequest("PATCH", `/api/admin/banners/${id}/activate`, {}),
    onSuccess: () => { refreshBanners(); toast({ title: "Banner activated" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed", variant: "destructive" }),
  });

  const deactivateBannersMutation = useMutation({
    mutationFn: () => apiRequest("PATCH", "/api/admin/banners/deactivate/all", {}),
    onSuccess: () => { refreshBanners(); toast({ title: "All banners deactivated" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed", variant: "destructive" }),
  });

  const deleteBannerMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/admin/banners/${id}`, {}),
    onSuccess: () => { refreshBanners(); toast({ title: "Banner deleted" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed", variant: "destructive" }),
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

  const chatRoomStatusMutation = useMutation({
    mutationFn: ({ roomId, status }: { roomId: number; status: string }) =>
      apiRequest("PATCH", `/api/admin/chat/rooms/${roomId}/status`, { status }),
    onSuccess: (_, { roomId, status }) => {
      refetchRooms();
      setChatRoomsList(prev => prev.map(r => r.id === roomId ? { ...r, status } : r));
      if (selectedRoom?.id === roomId) setSelectedRoom(prev => prev ? { ...prev, status } : prev);
      toast({ title: "Updated", description: "Ticket status updated." });
    },
    onError: () => toast({ title: "Error", description: "Could not update ticket status.", variant: "destructive" }),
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

  // Admin: fetch all sent notifications for management
  const { data: adminNotifList = [], refetch: refetchAdminNotifs } = useQuery<any[]>({
    queryKey: ["/api/admin/notifications/list"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/notifications/list");
      return res.json();
    },
    enabled: tab === "notifications",
    refetchInterval: 10000,
  });

  const deleteAdminNotifMutation = useMutation({
    mutationFn: async ({ notifId, userId }: { notifId: number; userId?: string }) => {
      const url = userId
        ? `/api/admin/notifications/${notifId}/user/${userId}`
        : `/api/admin/notifications/${notifId}`;
      const res = await apiRequest("DELETE", url);
      return res.json();
    },
    onSuccess: () => {
      refetchAdminNotifs();
      toast({ title: "Notification deleted from all user inboxes." });
    },
  });

  // ── Admin Disputes ─────────────────────────────────────────────────────────
  const [selectedDispute, setSelectedDispute] = useState<any>(null);
  const [disputeAdminNotes, setDisputeAdminNotes] = useState("");
  const [disputeNewStatus, setDisputeNewStatus] = useState("");

  const { data: txDisputesList = [], refetch: refetchTxDisputes } = useQuery<any[]>({
    queryKey: ["/api/admin/disputes"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/disputes");
      return res.json();
    },
    enabled: tab === "disputes",
    refetchInterval: 15000,
  });

  const updateTxDisputeMutation = useMutation({
    mutationFn: async ({ id, status, adminNotes }: { id: string; status: string; adminNotes: string }) => {
      const res = await apiRequest("PATCH", `/api/admin/disputes/${id}`, { status, adminNotes });
      return res.json();
    },
    onSuccess: () => {
      refetchTxDisputes();
      setSelectedDispute(null);
      toast({ title: "Dispute updated. User has been notified." });
    },
    onError: (e: any) => toast({ title: "Update failed", description: e.message, variant: "destructive" }),
  });

  const sendNotifMutation = useMutation({
    mutationFn: async (data: { target: "all" | "user"; userId?: string; title: string; body: string; type: string }) => {
      const res = await apiRequest("POST", "/api/admin/notifications/send", data);
      return res.json() as Promise<{ ok: boolean; sent: number }>;
    },
    onSuccess: (data) => {
      const count = data?.sent ?? 1;
      toast({ title: "✅ Notification dispatched", description: `Delivered to ${count} user${count !== 1 ? "s" : ""} successfully.` });
      setNotifTitle(""); setNotifBody(""); setNotifUserId(""); setNotifUserSearch(""); setNotifTarget("all"); setNotifType("info");
    },
    onError: (e: any) => toast({ title: "Error", description: e?.message || "Could not send notification.", variant: "destructive" }),
  });

  const { data: adminInvitesList = [], refetch: refetchInvites } = useQuery<any[]>({
    queryKey: ["/api/admin/invites"],
    enabled: isSuperAdmin && tab === "admin-members",
  });

  // ── Pricing Tiers & Referrals ───────────────────────────────────────────────
  const [editingTier, setEditingTier] = useState<any>(null);
  const [showTierForm, setShowTierForm] = useState(false);
  const [tierForm, setTierForm] = useState({ label: "", minAmount: "", maxAmount: "", standardFee: "", tokenFee: "", sortOrder: "0", isActive: true });
  const [tokenAdjustUserId, setTokenAdjustUserId] = useState("");
  const [tokenAdjustDelta, setTokenAdjustDelta] = useState("");
  const [tokenAdjustReason, setTokenAdjustReason] = useState("");

  const { data: pricingTiers = [], refetch: refetchPricingTiers } = useQuery<any[]>({
    queryKey: ["/api/admin/pricing-tiers"],
    queryFn: async () => { const r = await apiRequest("GET", "/api/admin/pricing-tiers"); return r.json(); },
    enabled: tab === "pricing",
  });
  const { data: referralData, refetch: refetchReferrals } = useQuery<any>({
    queryKey: ["/api/admin/referrals"],
    queryFn: async () => { const r = await apiRequest("GET", "/api/admin/referrals"); return r.json(); },
    enabled: tab === "pricing",
    refetchInterval: tab === "pricing" ? 30000 : false,
  });

  const createTierMutation = useMutation({
    mutationFn: async (data: any) => { const r = await apiRequest("POST", "/api/admin/pricing-tiers", data); return r.json(); },
    onSuccess: () => { refetchPricingTiers(); setShowTierForm(false); setTierForm({ label: "", minAmount: "", maxAmount: "", standardFee: "", tokenFee: "", sortOrder: "0", isActive: true }); toast({ title: "Pricing tier created" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });
  const updateTierMutation = useMutation({
    mutationFn: async ({ id, data }: { id: number; data: any }) => { const r = await apiRequest("PATCH", `/api/admin/pricing-tiers/${id}`, data); return r.json(); },
    onSuccess: () => { refetchPricingTiers(); setEditingTier(null); toast({ title: "Tier updated" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });
  const deleteTierMutation = useMutation({
    mutationFn: async (id: number) => { const r = await apiRequest("DELETE", `/api/admin/pricing-tiers/${id}`, {}); return r.json(); },
    onSuccess: () => { refetchPricingTiers(); toast({ title: "Tier deleted" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });
  const adjustTokensMutation = useMutation({
    mutationFn: async ({ userId, delta, reason }: { userId: string; delta: number; reason: string }) => {
      const r = await apiRequest("PATCH", `/api/admin/users/${userId}/adjust-tokens`, { delta, reason });
      return r.json();
    },
    onSuccess: (data) => { toast({ title: `Tokens updated — new balance: ${data.freeTransferTokens}` }); setTokenAdjustUserId(""); setTokenAdjustDelta(""); setTokenAdjustReason(""); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const revokeInviteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/admin/invites/${id}`, {}),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/admin/invites"] }); toast({ title: "Invitation revoked" }); },
    onError: () => toast({ title: "Error", description: "Could not revoke invitation.", variant: "destructive" }),
  });

  async function handleSendInvite(e: React.FormEvent) {
    e.preventDefault();
    setInviteError(""); setInviteSuccess("");
    if (!inviteEmail) return;
    setInviteLoading(true);
    try {
      const res = await apiRequest("POST", "/api/admin/invites", { email: inviteEmail, role: inviteRole });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Failed to send invitation");
      setInviteSuccess(`Invitation sent to ${inviteEmail}`);
      setInviteEmail("");
      refetchInvites();
    } catch (err: any) {
      setInviteError(err.message || "Failed to send invitation");
    } finally {
      setInviteLoading(false);
    }
  }

  // ── User Detail Panel ─────────────────────────────────────────
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [balanceAmount, setBalanceAmount] = useState("");
  const [balanceNote, setBalanceNote] = useState("");
  const [balanceMode, setBalanceMode] = useState<"credit" | "debit">("credit");
  const [creditType, setCreditType] = useState<"System Adjustment" | "Promotional Incentive" | "Reversal Settlement">("System Adjustment");
  const [showBalanceConfirm, setShowBalanceConfirm] = useState(false);
  const [showPurgeConfirm, setShowPurgeConfirm] = useState(false);
  const [purgeSubmitted, setPurgeSubmitted] = useState(false);
  const [showSuspendConfirm, setShowSuspendConfirm] = useState(false);
  const [restrictionReason, setRestrictionReason] = useState("");
  const [showEditProfile, setShowEditProfile] = useState(false);
  const [editFirstName, setEditFirstName] = useState("");
  const [editLastName, setEditLastName] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [permissions, setPermissions] = useState({
    canBuyAirtime: true,
    canBuyData: true,
    canPayElectricity: true,
    canPayCableTV: true,
    canFundWallet: true,
    canUseWallet: true,
  });

  const { data: userDetail, isLoading: userDetailLoading, refetch: refetchUserDetail } = useQuery<{
    user: any; wallet: any; transactions: any[]; chatRoom: any;
  }>({
    queryKey: ["/api/admin/users", selectedUserId, "details"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/users/${selectedUserId}/details`, { credentials: "include" });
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

  const unlockNameEditMutation = useMutation({
    mutationFn: async ({ userId, allow }: { userId: string; allow: boolean }) => {
      const res = await apiRequest("PATCH", `/api/admin/users/${userId}/unlock-name-edit`, { allow });
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({
        title: vars.allow ? "Edit unlocked" : "Edit lock restored",
        description: vars.allow
          ? "User can now update their name. Permission auto-revokes after they save."
          : "Name edit permission has been revoked.",
      });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed.", variant: "destructive" }),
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

  const unblockMutation = useMutation({
    mutationFn: ({ userId }: { userId: string }) => apiRequest("POST", `/api/admin/users/${userId}/unblock`),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "Account unblocked", description: "User can now set a new Transfer PIN." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to unblock.", variant: "destructive" }),
  });

  const unlockLoginMutation = useMutation({
    mutationFn: ({ userId }: { userId: string }) => apiRequest("POST", `/api/admin/users/${userId}/unlock-login`),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "Login unlocked", description: "User can now sign in again." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to unlock login.", variant: "destructive" }),
  });

  const triggerPinResetMutation = useMutation({
    mutationFn: ({ userId }: { userId: string }) => apiRequest("POST", `/api/admin/users/${userId}/trigger-pin-reset`),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "PIN reset triggered", description: "User will be prompted to set a new Transfer PIN on next login." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to reset PIN.", variant: "destructive" }),
  });

  const clearDeviceMutation = useMutation({
    mutationFn: ({ userId }: { userId: string }) => apiRequest("POST", `/api/admin/users/${userId}/clear-device`),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "Device binding cleared", description: "User will complete enhanced verification on next login." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to clear device binding.", variant: "destructive" }),
  });

  const kycOverrideMutation = useMutation({
    mutationFn: ({ userId, tier }: { userId: string; tier: number }) =>
      apiRequest("PATCH", `/api/admin/users/${userId}/kyc`, { kycTier: tier }),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "KYC tier updated" });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to update KYC tier.", variant: "destructive" }),
  });

  const permissionsMutation = useMutation({
    mutationFn: (perms: any) =>
      apiRequest("PATCH", `/api/admin/users/${selectedUserId}/permissions`, perms),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "Permissions updated", description: "Access restrictions updated successfully." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to update permissions.", variant: "destructive" }),
  });

  const rbacMutation = useMutation({
    mutationFn: ({ userId, updates }: { userId: string; updates: Record<string, boolean> }) =>
      apiRequest("PATCH", `/api/admin/users/${userId}/rbac`, updates),
    onSuccess: () => {
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast({ title: "RBAC updated", description: "Role permissions updated successfully." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to update role.", variant: "destructive" }),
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
    setShowBalanceConfirm(true);
  };

  const confirmBalanceUpdate = () => {
    if (!selectedUserId || !balanceAmount) return;
    const amt = parseFloat(balanceAmount);
    if (isNaN(amt) || amt <= 0) return;
    setShowBalanceConfirm(false);
    balanceMutation.mutate({
      userId: selectedUserId,
      amount: balanceMode === "credit" ? amt : -amt,
      note: balanceNote.trim() || (balanceMode === "credit" ? creditType : "System Adjustment"),
    });
  };

  const handleSuspendClick = () => {
    if (!suspendReason.trim()) return;
    setShowSuspendConfirm(true);
  };

  const confirmSuspend = () => {
    setShowSuspendConfirm(false);
    suspendMutation.mutate({ userId: userDetail?.user?.id, suspend: true, reason: suspendReason || undefined });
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

  // Fetch rooms via REST API — always enabled, fast poll on chat or live-chat-support tab, slow otherwise
  const { data: restRooms, refetch: refetchRooms } = useQuery<any[]>({
    queryKey: ["/api/admin/chat/rooms"],
    enabled: true,
    refetchInterval: (tab === "chat" || (tab === "support" && supportSubTab === "live-chat")) ? 3000 : 20000,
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

  const filterText = search.toLowerCase();
  const adminUsers = (allUsers ?? []).filter(u => u.isAdmin || u.id === SUPER_ADMIN_ID);

  // Admin Members search: find user by exact email or partial match
  const adminMembersSearchResult = adminMembersSearch.trim() 
    ? (allUsers ?? []).find(u => u.email?.toLowerCase() === adminMembersSearch.toLowerCase())
    : null;

  const { data: pendingKyc = [] } = useQuery<any[]>({
    queryKey: ["/api/admin/kyc/pending"],
    refetchInterval: tab === "kyc" ? 15000 : 60000,
  });

  const tabs: { key: AdminTab; label: string; icon: any; count?: number }[] = [
    { key: "overview", label: "Overview", icon: LayoutDashboard },
    { key: "users", label: "Users", icon: Users, count: stats?.totalUsers },
    ...(isSuperAdmin ? [{ key: "admin-members" as const, label: "Admin Members", icon: Crown, count: adminUsers.length }] : []),
    { key: "transactions", label: "Transactions", icon: ArrowLeftRight, count: stats?.totalTransactions },
    { key: "kyc", label: "KYC Review", icon: ShieldCheck, count: pendingKyc.length || undefined },
    { key: "disputes", label: "Disputes", icon: AlertTriangle },
    { key: "support", label: "Support", icon: HeadphonesIcon, count: stats?.totalSupportMessages },
    { key: "chat", label: "Live Chat", icon: MessageCircle, count: totalUnread || undefined },
    ...(isSuperAdmin ? [{ key: "controls" as const, label: "Kill Switches", icon: SlidersHorizontal }] : []),
    ...(isSuperAdmin || isCardAdmin ? [{ key: "cards" as const, label: isSuperAdmin ? "Card Settings" : "Card Support", icon: CreditCard }] : []),
    { key: "banners", label: "Banners", icon: Megaphone },
    { key: "notifications", label: "Notifications", icon: Bell },
    { key: "audit", label: "Audit Log", icon: ClipboardList },
    { key: "revenue", label: "Revenue", icon: BarChart3 },
    ...(isSuperAdmin ? [{ key: "security" as const, label: "Security", icon: ShieldCheck }] : []),
    { key: "guest-chat", label: "Landing Emails", icon: Mail },
    ...(isSuperAdmin ? [{ key: "audit-log" as const, label: "Audit Trail", icon: Clock }] : []),
    ...(isSuperAdmin ? [{ key: "pricing" as const, label: "Pricing & Referrals", icon: DollarSign }] : []),
    ...(isSuperAdmin ? [{ key: "compliance" as const, label: "Compliance", icon: ShieldAlert }] : []),
    ...(isSuperAdmin ? [{ key: "tx-monitor" as const, label: "TX Monitoring", icon: Activity }] : []),
    ...(isSuperAdmin ? [{ key: "doc-vault" as const, label: "Document Vault", icon: Database }] : []),
    ...(isSuperAdmin ? [{ key: "str-report" as const, label: "STR Reports", icon: AlertOctagon }] : []),
  ];

  // Grouped navigation for sidebar display
  const navGroups: { label: string; items: typeof tabs }[] = [
    { label: "Dashboard", items: tabs.filter(t => t.key === "overview") },
    { label: "Users", items: tabs.filter(t => ["users", "admin-members", "kyc"].includes(t.key)) },
    { label: "Financial", items: tabs.filter(t => ["transactions", "revenue", "pricing", "cards"].includes(t.key)) },
    { label: "Operations", items: tabs.filter(t => ["support", "chat", "guest-chat", "disputes"].includes(t.key)) },
    { label: "System", items: tabs.filter(t => ["controls", "banners", "notifications", "security", "audit", "audit-log", "compliance", "tx-monitor", "doc-vault", "str-report"].includes(t.key)) },
  ].filter(g => g.items.length > 0);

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

  // ── Session guard — placed here so ALL hooks above are always called first ──
  if (adminSessionState === "checking" || authLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#0a0a12]">
        <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }
  if (adminSessionState === "redirect") {
    window.location.replace("/admin-login");
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#0a0a12]">
        <p className="text-white/50 text-sm">Redirecting to login…</p>
      </div>
    );
  }

  return (
    /*
     * `admin-theme` re-declares the brand tokens as indigo/slate (see index.css).
     * The customer app is Pulse Coral; the admin console deliberately is not, so
     * staff can never mistake an internal screen for a customer one. Scoping it
     * at the root means every admin screen inherits it with no per-screen work.
     */
    <div className="admin-theme min-h-screen bg-sidebar">
    <div className="flex min-h-screen">
      {/* Mobile sidebar overlay */}
      {mobileSidebarOpen && (
        <div className="fixed inset-0 z-40 lg:hidden" onClick={() => setMobileSidebarOpen(false)}>
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
        </div>
      )}

      {/* Sidebar — permanent on desktop, slide-over on mobile */}
      <aside className={`fixed inset-y-0 left-0 z-50 lg:static lg:z-auto flex flex-col w-[260px] shrink-0 border-r border-sidebar-border bg-sidebar transform transition-transform duration-200 ease-in-out ${mobileSidebarOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0"}`}>
        {/* Logo area */}
        <div className="px-5 py-5 border-b border-sidebar-border">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-sidebar-primary flex items-center justify-center shadow-sm shrink-0">
              <Shield className="w-4 h-4 text-white" />
            </div>
            <div>
              <p className="text-sm font-bold text-sidebar-foreground">PulsePay</p>
              <p className="text-micro font-bold text-sidebar-primary uppercase tracking-[0.12em]">Admin Console</p>
            </div>
            {/* Mobile close button */}
            <button onClick={() => setMobileSidebarOpen(false)} className="lg:hidden ml-auto p-1.5 rounded-lg text-sidebar-foreground/60 hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="mt-3 flex items-center gap-2 px-3 py-2 rounded-lg bg-sidebar-accent border border-sidebar-border">
            {isSuperAdmin ? <Crown className="w-3 h-3 text-yellow-400 shrink-0" /> : <ShieldCheck className="w-3 h-3 text-sidebar-primary shrink-0" />}
            <span className="text-xs font-semibold text-sidebar-foreground">{isSuperAdmin ? "Super Administrator" : "Administrator"}</span>
          </div>
        </div>

        {/* Grouped Nav */}
        <nav className="flex-1 flex flex-col gap-1 px-3 py-3 overflow-y-auto scrollbar-hide">
          {navGroups.map((group) => (
            <div key={group.label} className="mb-1">
              <p className="px-3 py-1.5 text-micro font-bold text-sidebar-foreground/40 uppercase tracking-[0.1em]">{group.label}</p>
              {group.items.map((t) => (
                <button
                  key={t.key}
                  onClick={() => { navigateToTab(t.key); setMobileSidebarOpen(false); }}
                  data-testid={`admin-tab-${t.key}`}
                  className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-all duration-150 ${
                    tab === t.key
                      ? "bg-sidebar-primary/15 text-sidebar-primary font-semibold border border-sidebar-primary/20"
                      : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground border border-transparent"
                  }`}
                >
                  <t.icon className="w-4 h-4 shrink-0" />
                  <span className="flex-1 text-left truncate">{t.label}</span>
                  {t.count !== undefined && (
                    <span className={`text-micro px-1.5 py-0.5 rounded-md font-bold min-w-[1.2rem] text-center ${tab === t.key ? "bg-sidebar-primary/25 text-sidebar-primary" : "bg-sidebar-accent text-sidebar-foreground/50"}`}>
                      {t.count}
                    </span>
                  )}
                </button>
              ))}
            </div>
          ))}
        </nav>

        {/* Bottom user/actions */}
        <div className="border-t border-sidebar-border px-3 py-3 space-y-1">
          <button
            onClick={() => logout()}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-sidebar-foreground/60 hover:bg-red-500/10 hover:text-red-400 transition-all"
          >
            <LogOut className="w-4 h-4" /> Sign out
          </button>
          <div className="flex items-center gap-3 px-3 py-2.5 rounded-lg bg-sidebar-accent border border-sidebar-border mt-1">
            {user?.profileImageUrl ? (
              <img src={user.profileImageUrl} className="w-8 h-8 rounded-full object-cover ring-2 ring-sidebar-primary/30 shrink-0" alt="avatar" />
            ) : (
              <div className="w-8 h-8 rounded-full bg-sidebar-primary flex items-center justify-center text-white text-xs font-bold shrink-0">
                {(user?.firstName?.[0] || "A").toUpperCase()}
              </div>
            )}
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1">
                <p className="text-xs font-bold text-sidebar-foreground truncate">{user?.firstName || "Admin"}</p>
                {isSuperAdmin && <Crown className="w-3 h-3 text-yellow-400 shrink-0" />}
              </div>
              <p className="text-micro text-sidebar-foreground/50 truncate">{user?.email}</p>
            </div>
          </div>
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 min-w-0 flex flex-col bg-admin-content text-admin-content-foreground">
        {/* Top header bar */}
        <div className="flex items-center justify-between px-4 lg:px-6 py-3.5 border-b border-admin-header-border bg-admin-header/95 backdrop-blur-sm shrink-0">
          <div className="flex items-center gap-3">
            {/* Mobile hamburger */}
            <button
              onClick={() => setMobileSidebarOpen(true)}
              className="lg:hidden p-2 -ml-2 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              data-testid="btn-admin-mobile-menu"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" /></svg>
            </button>
            <div>
              <h2 className="font-bold text-base text-admin-content-foreground capitalize leading-tight">{tab.replace(/-/g, " ")}</h2>
              <p className="text-caption text-admin-muted-foreground font-medium hidden sm:block">PulsePay Admin Console</p>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 text-caption font-semibold text-emerald-700 dark:text-emerald-400">
              <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              Live
            </div>
            <ThemeToggle />
            <button
              onClick={() => logout()}
              data-testid="btn-admin-header-logout"
              className="lg:hidden flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 text-caption font-semibold hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
              Exit
            </button>
          </div>
        </div>

        {/* Scrollable content area */}
        <div className="flex-1 overflow-y-auto p-4 lg:p-6 space-y-5 bg-admin-content">

        {/* Tab content */}
        {tab === "overview" && (
          <div className="space-y-4">
            {/* Stats grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {statsLoading ? (
                <>
                  {Array(4).fill(null).map((_, i) => <Skeleton key={i} className="h-[120px] rounded-2xl" />)}
                </>
              ) : (
                <>
                  <StatCard icon={Users} label="Total Users" value={stats?.totalUsers || 0} color="bg-gradient-to-br from-blue-500 to-cyan-500" />
                  <StatCard icon={ArrowLeftRight} label="Transactions" value={stats?.totalTransactions || 0} color="bg-gradient-to-br from-green-500 to-emerald-500" />
                  <StatCard icon={TrendingUp} label="Total Volume" value={`₦${parseFloat(stats?.totalVolume || "0").toLocaleString("en-NG", { maximumFractionDigits: 2 })}`} color="bg-gradient-to-br from-purple-500 to-pink-500" />
                  <StatCard icon={HeadphonesIcon} label="Support Messages" value={stats?.totalSupportMessages || 0} color="bg-gradient-to-br from-orange-500 to-red-500" />
                </>
              )}
            </div>

            {/* Quick stats */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="bg-card border border-border/60 rounded-2xl p-6 shadow-e1">
                <h3 className="font-bold flex items-center gap-2 mb-4"><Users className="w-4 h-4" /> Recent Users</h3>
                {usersLoading ? (
                  <div className="space-y-3">{Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
                ) : (allUsers ?? []).slice(0, 5).length === 0 ? (
                  <p className="text-xs text-muted-foreground">No users yet</p>
                ) : (
                  <div className="space-y-2">
                    {(allUsers ?? []).slice(0, 5).map((u: any) => (
                      <button key={u.id} onClick={() => navigateToUser(u.id)} className="w-full flex items-center gap-2 p-2 rounded-lg hover:bg-muted transition-colors text-left">
                        {u.profileImageUrl ? (
                          <img src={u.profileImageUrl} className="w-8 h-8 rounded-full object-cover" alt="avatar" />
                        ) : (
                          <div className="w-8 h-8 rounded-full bg-muted border border-border flex items-center justify-center text-foreground text-xs font-bold">
                            {(u.firstName?.[0] || "U").toUpperCase()}
                          </div>
                        )}
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-semibold truncate">{u.firstName}</p>
                          <p className="text-micro text-muted-foreground truncate">{u.email}</p>
                        </div>
                        {(u.isAdmin || u.id === SUPER_ADMIN_ID) && <ShieldCheck className="w-3.5 h-3.5 text-primary shrink-0" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="bg-card border border-border/60 rounded-2xl p-6 shadow-e1">
                <h3 className="font-bold flex items-center gap-2 mb-4"><ArrowLeftRight className="w-4 h-4" /> Recent Transactions</h3>
                {txsLoading ? (
                  <div className="space-y-3">{Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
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
                            <p className="text-xs font-semibold capitalize truncate">{tx.type}</p>
                            <p className="text-micro text-muted-foreground truncate">{tx.note}</p>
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
        )}

        {tab === "users" && (
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input placeholder="Search by name or email..." value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9" data-testid="admin-users-search" />
              </div>
              <Button
                variant="outline" size="sm"
                className="gap-1.5 text-xs shrink-0 rounded-lg"
                onClick={() => { const a = document.createElement("a"); a.href = `${API_BASE}/api/admin/export?type=users`; a.download = ""; document.body.appendChild(a); a.click(); document.body.removeChild(a); }}
                data-testid="btn-export-users-csv"
              >
                <FileDown className="w-3.5 h-3.5" /> Export CSV
              </Button>
              {isSuperAdmin && (
                <Button
                  variant="destructive" size="sm"
                  className="gap-1.5 text-xs shrink-0 rounded-lg"
                  onClick={() => setShowPurgeConfirm(true)}
                  disabled={purgeUsersMutation.isPending}
                  data-testid="btn-purge-users"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Purge Non-Admin Users
                </Button>
              )}
            </div>

            {/* Purge Non-Admin Users Confirmation Dialog */}
            <AlertDialog open={showPurgeConfirm} onOpenChange={setShowPurgeConfirm}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Purge All Non-Admin Users</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will permanently delete ALL non-admin users and their associated data including wallets, transactions, virtual cards, bank transfers, chat history, notifications, and all other records. Admin accounts will be preserved. This action cannot be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <div className="flex gap-3 justify-end">
                  <AlertDialogCancel asChild>
                    <Button variant="outline" size="sm">Cancel</Button>
                  </AlertDialogCancel>
                  <AlertDialogAction asChild>
                    <Button variant="destructive" size="sm" onClick={() => { if (purgeSubmitted) return; setPurgeSubmitted(true); purgeUsersMutation.mutate(); }} disabled={purgeUsersMutation.isPending || purgeSubmitted}>
                      {purgeUsersMutation.isPending ? "Purging..." : "Yes, Purge All"}
                    </Button>
                  </AlertDialogAction>
                </div>
              </AlertDialogContent>
            </AlertDialog>

            {selectedUserId ? (
              <div className="space-y-4">
                {userDetailLoading ? (
                  <div className="space-y-4">{Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>
                ) : userDetail ? (
                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    {/* User profile card */}
                    <div className="bg-card border border-border/60 rounded-2xl p-6 space-y-4 shadow-e1">
                      <div className="text-center">
                        {userDetail.user?.profileImageUrl ? (
                          <img src={userDetail.user.profileImageUrl} className="w-16 h-16 rounded-full object-cover mx-auto mb-3 ring-2 ring-primary/20" alt="avatar" />
                        ) : (
                          <div className="w-16 h-16 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-lg font-bold mx-auto mb-3">
                            {(userDetail.user?.firstName?.[0] || "U").toUpperCase()}
                          </div>
                        )}
                        <p className="font-bold">{userDetail.user?.firstName} {userDetail.user?.lastName}</p>
                        <p className="text-xs text-muted-foreground">{userDetail.user?.email}</p>
                        {(userDetail.user as any)?.phone && (
                          <p className="text-xs text-muted-foreground">{(userDetail.user as any).phone}</p>
                        )}
                      </div>

                      {/* Name edit permission — admin grants user the ability to update their own name */}
                      {userDetail.user?.id !== SUPER_ADMIN_ID && (
                        <div className="border-t border-border/50 pt-4">
                          <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide mb-2">Name Edit Permission</p>
                          {(userDetail.user as any)?.allowNameEdit ? (
                            <div className="space-y-2">
                              <div className="px-3 py-2 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-lg">
                                <p className="text-xs font-semibold text-green-700 dark:text-green-400">✓ Unlocked</p>
                                <p className="text-xs text-green-600 dark:text-green-500 mt-0.5">User can now edit their name. Permission auto-revokes after they save.</p>
                              </div>
                              <Button
                                size="sm"
                                variant="outline"
                                className="w-full border-red-200 text-red-600 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/30"
                                onClick={() => unlockNameEditMutation.mutate({ userId: userDetail.user.id, allow: false })}
                                disabled={unlockNameEditMutation.isPending}
                                data-testid="admin-revoke-name-edit"
                              >
                                Revoke Permission
                              </Button>
                            </div>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              className="w-full border-primary/30 text-primary hover:bg-primary/5"
                              onClick={() => unlockNameEditMutation.mutate({ userId: userDetail.user.id, allow: true })}
                              disabled={unlockNameEditMutation.isPending}
                              data-testid="admin-unlock-name-edit"
                            >
                              {unlockNameEditMutation.isPending ? "Granting..." : "🔓 Allow Name Edit"}
                            </Button>
                          )}
                        </div>
                      )}

                      {userDetail.wallet && (
                        <div className="border-t border-border/50 pt-4 space-y-3">
                          <div>
                            <p className="text-xs text-muted-foreground">Wallet Balance</p>
                            <p className="text-2xl font-bold">₦{parseFloat(userDetail.wallet.balance).toLocaleString("en-NG", { maximumFractionDigits: 2 })}</p>
                          </div>
                          <div className="space-y-2">
                            <Input type="number" placeholder="Enter amount" value={balanceAmount} onChange={(e) => setBalanceAmount(e.target.value)} className="text-sm" data-testid="admin-balance-input" />
                            <div className="flex gap-2">
                              <Button variant={balanceMode === "credit" ? "default" : "outline"} size="sm" onClick={() => setBalanceMode("credit")} className="flex-1" data-testid="admin-balance-credit"><PlusCircle className="w-3.5 h-3.5 mr-1" /> Credit</Button>
                              <Button variant={balanceMode === "debit" ? "default" : "outline"} size="sm" onClick={() => setBalanceMode("debit")} className="flex-1" data-testid="admin-balance-debit"><MinusCircle className="w-3.5 h-3.5 mr-1" /> Debit</Button>
                            </div>
                            {balanceMode === "credit" && (
                              <select
                                value={creditType}
                                onChange={(e) => setCreditType(e.target.value as typeof creditType)}
                                className="w-full text-sm px-3 py-2 rounded-lg border border-border bg-background focus:outline-none focus:ring-2 focus:ring-primary/30"
                                data-testid="admin-credit-type"
                              >
                                <option value="System Adjustment">System Adjustment</option>
                                <option value="Promotional Incentive">Promotional Incentive</option>
                                <option value="Reversal Settlement">Reversal Settlement</option>
                              </select>
                            )}
                            <Input placeholder="Custom narrative (overrides type)" value={balanceNote} onChange={(e) => setBalanceNote(e.target.value)} className="text-sm" data-testid="admin-balance-note" />
                            <Button onClick={handleBalanceSubmit} disabled={!(balanceAmount && parseFloat(balanceAmount) > 0) || balanceMutation.isPending} className="w-full" data-testid="admin-balance-submit">{balanceMutation.isPending ? "Updating..." : "Update Balance"}</Button>
                          </div>
                        </div>
                      )}

                      {/* Balance Confirmation Dialog */}
                      <AlertDialog open={showBalanceConfirm} onOpenChange={setShowBalanceConfirm}>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Confirm Wallet Update</AlertDialogTitle>
                            <AlertDialogDescription>
                              Are you sure you want to <span className="font-semibold text-foreground">{balanceMode} ₦{balanceAmount || "0"}</span> to this user's wallet?
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <div className="flex gap-3 justify-end">
                            <AlertDialogCancel asChild>
                              <Button variant="outline" size="sm">Cancel</Button>
                            </AlertDialogCancel>
                            <AlertDialogAction asChild>
                              <Button size="sm" onClick={confirmBalanceUpdate}>Confirm</Button>
                            </AlertDialogAction>
                          </div>
                        </AlertDialogContent>
                      </AlertDialog>

                      {userDetail.user?.id !== SUPER_ADMIN_ID && (
                        <div className="border-t border-border/50 pt-4">
                          {!userDetail.user?.isSuspended ? (
                            <div className="space-y-2">
                              <Input placeholder="Reason..." value={suspendReason} onChange={(e) => setSuspendReason(e.target.value)} className="text-sm" data-testid="admin-suspend-reason" />
                              <Button variant="destructive" size="sm" className="w-full" onClick={handleSuspendClick} disabled={!suspendReason.trim() || suspendMutation.isPending} data-testid="admin-suspend-btn"><Ban className="w-3.5 h-3.5 mr-1" /> {suspendMutation.isPending ? "Suspending..." : "Suspend"}</Button>
                            </div>
                          ) : (
                            <Button size="sm" className="w-full" onClick={() => suspendMutation.mutate({ userId: userDetail.user.id, suspend: false })} disabled={suspendMutation.isPending} data-testid="admin-unsuspend-btn"><Undo2 className="w-3.5 h-3.5 mr-1" /> {suspendMutation.isPending ? "Reinstating..." : "Reinstate"}</Button>
                          )}
                        </div>
                      )}

                      {/* Suspend Confirmation Dialog */}
                      <AlertDialog open={showSuspendConfirm} onOpenChange={setShowSuspendConfirm}>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Confirm Suspension</AlertDialogTitle>
                            <AlertDialogDescription>
                              Are you sure you want to suspend this user? They will be unable to log in.
                              <div className="mt-3 p-3 bg-muted/50 rounded-lg">
                                <p className="text-xs font-semibold text-foreground mb-1">Reason:</p>
                                <p className="text-xs text-foreground">{suspendReason}</p>
                              </div>
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <div className="flex gap-3 justify-end">
                            <AlertDialogCancel asChild>
                              <Button variant="outline" size="sm">Cancel</Button>
                            </AlertDialogCancel>
                            <AlertDialogAction asChild>
                              <Button size="sm" variant="destructive" onClick={confirmSuspend}>Suspend</Button>
                            </AlertDialogAction>
                          </div>
                        </AlertDialogContent>
                      </AlertDialog>

                      {/* PIN Management — always visible for non-super-admin users */}
                      {userDetail.user?.id !== SUPER_ADMIN_ID && (
                        <div className="border-t border-border/50 pt-4 space-y-2">
                          <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">PIN Management</p>
                          {userDetail.user?.hasPin ? (
                            <p className="text-xs text-muted-foreground">Transfer PIN is set. Force reset to make the user create a new one.</p>
                          ) : (
                            <p className="text-xs text-amber-600 dark:text-amber-400">⚠ User has no Transfer PIN set.</p>
                          )}
                          <Button size="sm" variant="outline" className="w-full border-blue-300 text-blue-700 hover:bg-blue-50 dark:text-blue-400 dark:border-blue-700 dark:hover:bg-blue-950/30" onClick={() => triggerPinResetMutation.mutate({ userId: userDetail.user.id })} disabled={triggerPinResetMutation.isPending} data-testid="admin-trigger-pin-reset-btn">
                            <KeyRound className="w-3.5 h-3.5 mr-1" /> {triggerPinResetMutation.isPending ? "Resetting..." : "Reset Transaction PIN"}
                          </Button>
                        </div>
                      )}

                      {/* Security Locks — PIN lockout and login block */}
                      {userDetail.user?.id !== SUPER_ADMIN_ID && (userDetail.user?.isManuallyLocked || (userDetail.user?.accountLockedUntil && new Date(userDetail.user.accountLockedUntil) > new Date()) || userDetail.user?.isLoginBlocked) && (
                        <div className="border-t border-border/50 pt-4 space-y-2">
                          <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Security Locks</p>
                          {(userDetail.user?.isManuallyLocked || (userDetail.user?.accountLockedUntil && new Date(userDetail.user.accountLockedUntil) > new Date())) && (
                            <Button size="sm" variant="outline" className="w-full border-orange-300 text-orange-700 hover:bg-orange-50 dark:text-orange-400 dark:border-orange-700 dark:hover:bg-orange-950/30" onClick={() => unblockMutation.mutate({ userId: userDetail.user.id })} disabled={unblockMutation.isPending} data-testid="admin-unblock-btn">
                              <ShieldCheck className="w-3.5 h-3.5 mr-1" /> {unblockMutation.isPending ? "Unlocking..." : "Unlock Account (PIN)"}
                            </Button>
                          )}
                          {userDetail.user?.isLoginBlocked && (
                            <Button size="sm" variant="outline" className="w-full border-orange-300 text-orange-700 hover:bg-orange-50 dark:text-orange-400 dark:border-orange-700 dark:hover:bg-orange-950/30" onClick={() => unlockLoginMutation.mutate({ userId: userDetail.user.id })} disabled={unlockLoginMutation.isPending} data-testid="admin-unlock-login-btn">
                              <RotateCcw className="w-3.5 h-3.5 mr-1" /> {unlockLoginMutation.isPending ? "Unlocking..." : "Unlock Login"}
                            </Button>
                          )}
                        </div>
                      )}

                      {/* CBN Device Binding Override */}
                      {userDetail.user?.id !== SUPER_ADMIN_ID && (userDetail.user?.boundDeviceId || userDetail.user?.accountState === "PENDING_REACTIVATION") && (
                        <div className="border-t border-border/50 pt-4 space-y-2">
                          <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Device Binding (CBN)</p>
                          {userDetail.user?.accountState === "PENDING_REACTIVATION" ? (
                            <div className="px-3 py-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg">
                              <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">⚠ Pending Reactivation</p>
                              <p className="text-xs text-amber-600 dark:text-amber-500 mt-0.5">User will complete enhanced MFA on next login. A ₦20,000/day limit applies for 24 h after re-binding.</p>
                            </div>
                          ) : (
                            <p className="text-xs text-muted-foreground">Account is locked to a registered device. Clear to allow the user to bind a new device.</p>
                          )}
                          {userDetail.user?.reactivationLimitUntil && new Date(userDetail.user.reactivationLimitUntil) > new Date() && (
                            <div className="px-3 py-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg">
                              <p className="text-xs font-semibold text-blue-700 dark:text-blue-400">⏱ CBN 24 h Limit Active</p>
                              <p className="text-xs text-blue-600 dark:text-blue-500 mt-0.5">₦20,000/day cap expires {new Date(userDetail.user.reactivationLimitUntil).toLocaleString("en-NG")}</p>
                            </div>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            className="w-full border-amber-300 text-amber-700 hover:bg-amber-50 dark:text-amber-400 dark:border-amber-700 dark:hover:bg-amber-950/30"
                            onClick={() => clearDeviceMutation.mutate({ userId: userDetail.user.id })}
                            disabled={clearDeviceMutation.isPending}
                            data-testid="admin-clear-device-btn"
                          >
                            <Smartphone className="w-3.5 h-3.5 mr-1" />
                            {clearDeviceMutation.isPending ? "Clearing..." : "Clear Device Binding"}
                          </Button>
                        </div>
                      )}

                      {/* KYC Tier Override */}
                      <div className="border-t border-border/50 pt-4 space-y-2">
                        <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">KYC Tier Override</p>
                        <div className="flex gap-1">
                          {([0, 1, 2, 3] as const).map((tier) => (
                            <button
                              key={tier}
                              onClick={() => kycOverrideMutation.mutate({ userId: userDetail.user.id, tier })}
                              disabled={kycOverrideMutation.isPending}
                              className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-colors ${(userDetail.user?.kycTier ?? 0) === tier ? "bg-primary text-primary-foreground" : "bg-muted hover:bg-muted/80 text-foreground"}`}
                              data-testid={`admin-kyc-tier-${tier}`}
                            >
                              T{tier}
                            </button>
                          ))}
                        </div>
                        {kycOverrideMutation.isPending && <p className="text-xs text-muted-foreground text-center">Updating...</p>}
                      </div>

                      {/* RBAC Role Assignments — super-admin only */}
                      {isSuperAdmin && userDetail.user?.id !== SUPER_ADMIN_ID && userDetail.user?.isAdmin && (
                        <div className="border-t border-border/50 pt-4">
                          <h4 className="text-sm font-bold mb-3">Role Permissions (RBAC)</h4>
                          <div className="space-y-2">
                            {[
                              { key: "isFinanceAdmin", label: "Finance Admin", desc: "Revenue & balance adjustments" },
                              { key: "isSupportAdmin", label: "Support Admin", desc: "Support chat & tickets" },
                              { key: "isCardAdmin", label: "Card Admin", desc: "Card management & support" },
                            ].map(({ key, label, desc }) => (
                              <div key={key} className="flex items-center justify-between p-2 rounded-lg bg-muted/50">
                                <div>
                                  <p className="text-xs font-semibold">{label}</p>
                                  <p className="text-micro text-muted-foreground">{desc}</p>
                                </div>
                                <button
                                  onClick={() => rbacMutation.mutate({ userId: userDetail.user.id, updates: { [key]: !userDetail.user[key] } })}
                                  disabled={rbacMutation.isPending}
                                  className="shrink-0"
                                  data-testid={`rbac-toggle-${key}`}
                                >
                                  {userDetail.user[key]
                                    ? <ToggleRight className="w-8 h-8 text-green-500" />
                                    : <ToggleLeft className="w-8 h-8 text-muted-foreground" />}
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Access Control Section */}
                      {userDetail.user?.id !== SUPER_ADMIN_ID && (
                        <div className="border-t border-border/50 pt-4">
                          <h4 className="text-sm font-bold mb-3">Access Control</h4>
                          <div className="space-y-2">
                            <label className="flex items-center gap-2 p-2 rounded hover:bg-muted/50 cursor-pointer">
                              <input type="checkbox" checked={permissions.canBuyAirtime} onChange={(e) => setPermissions({ ...permissions, canBuyAirtime: e.target.checked })} className="rounded w-4 h-4" />
                              <span className="text-xs">Buy Airtime</span>
                            </label>
                            <label className="flex items-center gap-2 p-2 rounded hover:bg-muted/50 cursor-pointer">
                              <input type="checkbox" checked={permissions.canBuyData} onChange={(e) => setPermissions({ ...permissions, canBuyData: e.target.checked })} className="rounded w-4 h-4" />
                              <span className="text-xs">Buy Data</span>
                            </label>
                            <label className="flex items-center gap-2 p-2 rounded hover:bg-muted/50 cursor-pointer">
                              <input type="checkbox" checked={permissions.canPayElectricity} onChange={(e) => setPermissions({ ...permissions, canPayElectricity: e.target.checked })} className="rounded w-4 h-4" />
                              <span className="text-xs">Pay Electricity</span>
                            </label>
                            <label className="flex items-center gap-2 p-2 rounded hover:bg-muted/50 cursor-pointer">
                              <input type="checkbox" checked={permissions.canPayCableTV} onChange={(e) => setPermissions({ ...permissions, canPayCableTV: e.target.checked })} className="rounded w-4 h-4" />
                              <span className="text-xs">Pay Cable TV</span>
                            </label>
                            <label className="flex items-center gap-2 p-2 rounded hover:bg-muted/50 cursor-pointer">
                              <input type="checkbox" checked={permissions.canFundWallet} onChange={(e) => setPermissions({ ...permissions, canFundWallet: e.target.checked })} className="rounded w-4 h-4" />
                              <span className="text-xs">Fund Wallet</span>
                            </label>
                            <label className="flex items-center gap-2 p-2 rounded hover:bg-muted/50 cursor-pointer">
                              <input type="checkbox" checked={permissions.canUseWallet} onChange={(e) => setPermissions({ ...permissions, canUseWallet: e.target.checked })} className="rounded w-4 h-4" />
                              <span className="text-xs">Use Wallet</span>
                            </label>
                          </div>
                          <Input placeholder="Restriction reason..." value={restrictionReason} onChange={(e) => setRestrictionReason(e.target.value)} className="text-sm mt-3" data-testid="admin-restriction-reason" />
                          <Button size="sm" className="w-full mt-2" onClick={() => permissionsMutation.mutate({ ...permissions, restrictionReason })} disabled={permissionsMutation.isPending} data-testid="admin-permissions-save">
                            {permissionsMutation.isPending ? "Saving..." : "Save Permissions"}
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* Transactions */}
                    <div className="lg:col-span-2 bg-card border border-border/60 rounded-2xl p-6">
                      <h3 className="font-bold mb-4">Transactions ({userDetail.transactions?.length || 0})</h3>
                      {userDetail.transactions && userDetail.transactions.length > 0 ? (
                        <div className="space-y-2 max-h-[500px] overflow-y-auto">
                          {userDetail.transactions.map((tx: any) => {
                            const Icon = getTxIcon(tx.type);
                            const txDate = tx.createdAt ? format(new Date(tx.createdAt), "MMM d, HH:mm") : "—";
                            return (
                              <div key={tx.id} className="flex items-center gap-3 p-3 rounded-lg bg-muted/50 hover:bg-muted transition-colors">
                                <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${getTxColor(tx.type)}`}><Icon className="w-5 h-5" /></div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2">
                                    <p className="text-xs font-semibold capitalize">{tx.type}</p>
                                    <span className="text-micro px-2 py-0.5 rounded-full bg-primary/10 text-primary font-mono">#{tx.id}</span>
                                  </div>
                                  <p className="text-micro text-muted-foreground truncate">{tx.note}</p>
                                  <p className="text-micro text-muted-foreground mt-0.5">{txDate}</p>
                                </div>
                                <div className="text-right shrink-0">
                                  <p className="text-xs font-bold">₦{parseFloat(tx.amount).toLocaleString("en-NG", { maximumFractionDigits: 2 })}</p>
                                  <StatusBadge status={tx.status} />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">No transactions</p>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="text-center text-muted-foreground">User not found</p>
                )}
              </div>
            ) : usersLoading ? (
              <div className="space-y-3">{Array(5).fill(null).map((_, i) => <Skeleton key={i} className="h-14" />)}</div>
            ) : filteredUsers.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground"><Users className="w-12 h-12 mx-auto mb-3 opacity-30" /><p>No users found</p></div>
            ) : (
              <div className="space-y-2">
                {filteredUsers.map((u: any) => (
                  <button key={u.id} onClick={() => navigateToUser(u.id)} data-testid={`admin-user-${u.id}`} className="w-full flex items-center gap-4 p-4 bg-card border border-border/60 rounded-xl hover:border-primary/50 transition-all text-left">
                    {u.profileImageUrl ? (
                      <img src={u.profileImageUrl} className="w-10 h-10 rounded-full object-cover ring-2 ring-primary/10" alt="avatar" />
                    ) : (
                      <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold">
                        {(u.firstName?.[0] || "U").toUpperCase()}
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold">{u.firstName} {u.lastName}</p>
                      <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {u.isSuspended && <Ban className="w-4 h-4 text-red-500" />}
                      {(u.isAdmin || u.id === SUPER_ADMIN_ID) && <ShieldCheck className="w-4 h-4 text-primary" />}
                      <ChevronRight className="w-4 h-4 text-muted-foreground" />
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === "transactions" && (
          <div className="space-y-4">
            {(pendingTransfers ?? []).length > 0 && (
              <div className="rounded-xl border border-amber-300/60 bg-amber-50 dark:bg-amber-950/20 p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <Clock className="w-4 h-4 text-amber-600" />
                  <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">
                    {(pendingTransfers ?? []).length} pending transfer{(pendingTransfers ?? []).length > 1 ? "s" : ""} need review
                  </p>
                </div>
                <div className="space-y-2">
                  {(pendingTransfers ?? []).map((t: any) => (
                    <div key={t.id} className="flex flex-wrap items-center gap-3 p-3 bg-card border border-border/60 rounded-lg" data-testid={`admin-pending-transfer-${t.id}`}>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold truncate">{t.recipientAccountName} · {t.recipientAccountNumber}</p>
                        <p className="text-xs text-muted-foreground">₦{Number(t.amount).toLocaleString()} · {t.recipientBankName} · {t.createdAt ? format(new Date(t.createdAt), "MMM d, h:mm a") : "—"}</p>
                      </div>
                      <Button size="sm" variant="outline" className="text-xs" disabled={requeryTransferMut.isPending}
                        onClick={() => requeryTransferMut.mutate({ id: t.id })} data-testid={`btn-requery-transfer-${t.id}`}>
                        Check with provider
                      </Button>
                      <Button size="sm" variant="outline" className="text-xs border-amber-400 text-amber-700" disabled={requeryTransferMut.isPending}
                        onClick={() => setConfirmAction({ kind: "flagRefund", id: t.id })}
                        data-testid={`btn-flag-refund-${t.id}`}>
                        Flag for refund
                      </Button>
                    </div>
                  ))}
                </div>
                <p className="text-caption text-amber-700/80">Flagging never moves money — it only sends the transfer to “Refund approvals” below for a finance admin to approve.</p>
              </div>
            )}

            {(pendingRefunds ?? []).length > 0 && (
              <div className="rounded-xl border border-emerald-300/60 bg-emerald-50 dark:bg-emerald-950/20 p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <Clock className="w-4 h-4 text-emerald-600" />
                  <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-300">
                    {(pendingRefunds ?? []).length} refund{(pendingRefunds ?? []).length > 1 ? "s" : ""} awaiting approval
                  </p>
                </div>
                <div className="space-y-2">
                  {(pendingRefunds ?? []).map((t: any) => (
                    <div key={t.id} className="flex flex-wrap items-center gap-3 p-3 bg-card border border-border/60 rounded-lg" data-testid={`admin-pending-refund-${t.id}`}>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold truncate">{t.recipientAccountName} · {t.recipientAccountNumber}</p>
                        <p className="text-xs text-muted-foreground">Refund ₦{(Number(t.amount) + Number(t.fee ?? 0)).toLocaleString()} · {t.recipientBankName} · {t.refundReason || "Transfer failed"}</p>
                      </div>
                      <Button size="sm" className="text-xs bg-emerald-600 hover:bg-emerald-700 text-white" disabled={refundDecisionMut.isPending}
                        onClick={() => setConfirmAction({ kind: "approveRefund", id: t.id, amount: Number(t.amount) + Number(t.fee ?? 0) })}
                        data-testid={`btn-approve-refund-${t.id}`}>
                        Approve refund
                      </Button>
                      <Button size="sm" variant="outline" className="text-xs" disabled={refundDecisionMut.isPending}
                        onClick={() => setConfirmAction({ kind: "rejectRefund", id: t.id })}
                        data-testid={`btn-reject-refund-${t.id}`}>
                        Reject
                      </Button>
                    </div>
                  ))}
                </div>
                <p className="text-caption text-emerald-700/80">Approving is the only action that credits a wallet, and each refund can be approved once.</p>
              </div>
            )}
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input placeholder="Search..." value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9" data-testid="admin-txs-search" />
              </div>
              <Button
                variant="outline" size="sm"
                className="gap-1.5 text-xs shrink-0 rounded-lg"
                onClick={() => { const a = document.createElement("a"); a.href = `${API_BASE}/api/admin/export?type=transactions&days=30`; a.download = ""; document.body.appendChild(a); a.click(); document.body.removeChild(a); }}
                data-testid="btn-export-txs-csv"
              >
                <FileDown className="w-3.5 h-3.5" /> Export CSV
              </Button>
            </div>

            {txsLoading ? (
              <div className="space-y-3">{Array(5).fill(null).map((_, i) => <Skeleton key={i} className="h-16" />)}</div>
            ) : filteredTxs.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground"><ArrowLeftRight className="w-12 h-12 mx-auto mb-3 opacity-30" /><p>No transactions found</p></div>
            ) : (
              <div className="space-y-2">
                {filteredTxs.map((tx: any) => {
                  const Icon = getTxIcon(tx.type);
                  const isIncoming = tx.type === "topup" || tx.type === "credit";
                  return (
                    <div key={tx.id} className="flex items-center gap-3 p-4 bg-card border border-border/60 rounded-xl hover:border-primary/50 transition-all" data-testid={`admin-tx-${tx.id}`}>
                      <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${getTxColor(tx.type)}`}><Icon className="w-5 h-5" /></div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold capitalize">{tx.type}</p>
                        <p className="text-xs text-muted-foreground">{tx.createdAt ? format(new Date(tx.createdAt), "MMM d, yyyy · h:mm a") : "—"}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`text-sm font-bold ${isIncoming ? "text-green-600 dark:text-green-400" : ""}`}>{isIncoming ? "+" : "−"}₦{Number(tx.amount).toLocaleString()}</p>
                        <StatusBadge status={tx.status} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === "support" && (
          <div className="space-y-4">
            {/* Sub-tab toggle */}
            <div className="flex gap-1 bg-muted/50 p-1 rounded-xl w-fit">
              <button
                onClick={() => setSupportSubTab("public")}
                data-testid="admin-support-subtab-public"
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${supportSubTab === "public" ? "bg-card shadow text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                <Mail className="w-4 h-4" />
                Public Messages
                {(supportMsgs ?? []).length > 0 && (
                  <span className="text-xs bg-primary/10 text-primary px-2 py-0.5 rounded-full font-bold">
                    {(supportMsgs ?? []).length}
                  </span>
                )}
              </button>
              <button
                onClick={() => setSupportSubTab("live-chat")}
                data-testid="admin-support-subtab-live-chat"
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${supportSubTab === "live-chat" ? "bg-card shadow text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                <MessageCircle className="w-4 h-4" />
                Live Chat Tickets
                {chatRoomsList.length > 0 && (
                  <span className="text-xs bg-primary/10 text-primary px-2 py-0.5 rounded-full font-bold">
                    {chatRoomsList.length}
                  </span>
                )}
              </button>
            </div>

            {/* ── PUBLIC MESSAGES sub-tab ─────────────────────────────── */}
            {supportSubTab === "public" && (
              <div className="space-y-4">
                <div className="flex gap-2 flex-wrap">
                  {(["all", "open", "resolved"] as const).map((f) => (
                    <Button key={f} variant={supportFilter === f ? "default" : "outline"} size="sm" onClick={() => setSupportFilter(f)} data-testid={`admin-support-filter-${f}`}>
                      {f === "all" ? "All" : f === "open" ? `Open (${openCount})` : `Resolved (${resolvedCount})`}
                    </Button>
                  ))}
                </div>

                {supportLoading ? (
                  <div className="space-y-3">{Array(5).fill(null).map((_, i) => <Skeleton key={i} className="h-16" />)}</div>
                ) : filteredMsgs.length === 0 ? (
                  <div className="text-center py-12 text-muted-foreground"><CheckCircle2 className="w-12 h-12 mx-auto mb-3 opacity-30" /><p>No public messages</p></div>
                ) : (
                  <div className="space-y-2">
                    {filteredMsgs.map((m: any) => (
                      <div key={m.id} className={`bg-card border rounded-xl cursor-pointer transition-all ${expandedMsg === m.id ? "border-primary/50 shadow-lg" : "border-border/60"}`} onClick={() => setExpandedMsg(expandedMsg === m.id ? null : m.id)} data-testid={`admin-support-${m.id}`}>
                        {/* Collapsed Header */}
                        <div className="p-4 flex items-start justify-between gap-4">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-1.5">
                              <span className="text-micro px-2 py-0.5 rounded-full font-bold uppercase tracking-wide bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400 shrink-0">Public Message</span>
                              <span className={`text-micro px-2.5 py-0.5 rounded-full font-bold shrink-0 uppercase tracking-wide ${m.status === "open" ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400" : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"}`}>{m.status}</span>
                            </div>
                            <p className="text-sm font-bold truncate mb-1">{m.subject}</p>
                            <p className="text-xs text-muted-foreground mb-1">{m.name || "Anonymous"} · <a href={`mailto:${m.email}`} className="hover:underline">{m.email}</a>{m.phone && <> · {m.phone}</>}</p>
                            <p className="text-xs text-muted-foreground">{m.createdAt ? format(new Date(m.createdAt), "MMM dd, yyyy · hh:mm a") : "Date unavailable"}</p>
                          </div>
                          {expandedMsg === m.id ? <ChevronUp className="w-5 h-5 text-muted-foreground shrink-0 mt-1" /> : <ChevronDown className="w-5 h-5 text-muted-foreground shrink-0 mt-1" />}
                        </div>

                        {/* Expanded Details */}
                        {expandedMsg === m.id && (
                          <div className="border-t border-border/50 bg-muted/20 p-4 space-y-4">
                            <div className="space-y-2 pb-3 border-b border-border/50">
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                <div>
                                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Sender Name</p>
                                  <p className="text-sm font-medium text-foreground mt-0.5">{m.name || "Anonymous"}</p>
                                </div>
                                <div>
                                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Email</p>
                                  <p className="text-sm font-medium text-foreground mt-0.5"><a href={`mailto:${m.email}`} className="text-primary hover:underline">{m.email}</a></p>
                                </div>
                                {m.phone && (
                                  <div>
                                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Phone</p>
                                    <p className="text-sm font-medium text-foreground mt-0.5">{m.phone}</p>
                                  </div>
                                )}
                                <div>
                                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Submitted</p>
                                  <p className="text-sm font-medium text-foreground mt-0.5">{m.createdAt ? format(new Date(m.createdAt), "MMM dd, yyyy · hh:mm a") : "Date unavailable"}</p>
                                </div>
                                <div>
                                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Status</p>
                                  <span className={`inline-block text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wide mt-1 ${m.status === "open" ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400" : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"}`}>{m.status}</span>
                                </div>
                              </div>
                            </div>
                            <div>
                              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Subject</p>
                              <p className="text-sm font-medium text-foreground bg-background rounded-lg p-3 border border-border/30">{m.subject}</p>
                            </div>
                            <div>
                              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Message</p>
                              <p className="text-sm text-foreground whitespace-pre-wrap bg-background rounded-lg p-4 border border-border/30 max-h-80 overflow-y-auto">{m.message}</p>
                            </div>
                            <div className="flex gap-2 pt-2">
                              <Button size="sm" variant={m.status === "open" ? "default" : "outline"} onClick={(e) => { e.stopPropagation(); statusMutation.mutate({ id: m.id, status: "open" }); }} disabled={statusMutation.isPending} data-testid={`admin-support-status-open-${m.id}`} className="flex-1">
                                <Clock className="w-3.5 h-3.5 mr-2" />Mark as Open
                              </Button>
                              <Button size="sm" variant={m.status === "resolved" ? "default" : "outline"} onClick={(e) => { e.stopPropagation(); statusMutation.mutate({ id: m.id, status: "resolved" }); }} disabled={statusMutation.isPending} data-testid={`admin-support-status-resolved-${m.id}`} className="flex-1">
                                <CheckCircle2 className="w-3.5 h-3.5 mr-2" />Mark as Resolved
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* ── LIVE CHAT TICKETS sub-tab ───────────────────────────── */}
            {supportSubTab === "live-chat" && (() => {
              const liveFiltered = chatRoomsList.filter(r =>
                liveChatFilter === "all" || r.status === liveChatFilter
              );
              const openLive = chatRoomsList.filter(r => r.status === "open" || !r.status).length;
              const pendingLive = chatRoomsList.filter(r => r.status === "pending").length;
              const resolvedLive = chatRoomsList.filter(r => r.status === "resolved").length;
              const reopenedLive = chatRoomsList.filter(r => r.status === "reopened").length;
              return (
                <div className="space-y-4">
                  <div className="flex gap-2 flex-wrap">
                    {(["all", "open", "pending", "reopened", "resolved"] as const).map((f) => (
                      <Button key={f} variant={liveChatFilter === f ? "default" : "outline"} size="sm" onClick={() => setLiveChatFilter(f)} data-testid={`admin-chat-filter-${f}`}
                        className={f === "reopened" && reopenedLive > 0 ? "border-orange-400 text-orange-700 hover:bg-orange-50 dark:text-orange-400 dark:border-orange-600" : ""}
                      >
                        {f === "all" ? `All (${chatRoomsList.length})`
                          : f === "open" ? `Open (${openLive})`
                          : f === "pending" ? `Pending (${pendingLive})`
                          : f === "reopened" ? `Reopened (${reopenedLive})`
                          : `Resolved (${resolvedLive})`}
                      </Button>
                    ))}
                  </div>

                  {liveFiltered.length === 0 ? (
                    <div className="text-center py-12 text-muted-foreground">
                      <MessageCircle className="w-12 h-12 mx-auto mb-3 opacity-30" />
                      <p>No live chat tickets</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {liveFiltered.map((room: any) => {
                        const name = room.firstName ? `${room.firstName} ${room.lastName || ""}`.trim() : room.email || `User #${room.userId?.slice(-4)}`;
                        const lastMsg = room.lastMessage ? (typeof room.lastMessage === "string" ? room.lastMessage : (room.lastMessage as any).message) : null;
                        const ticketStatus = room.status || "open";
                        return (
                          <div key={room.id} className="bg-card border border-border/60 rounded-xl p-4" data-testid={`admin-chat-ticket-${room.id}`}>
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-start gap-3 flex-1 min-w-0">
                                <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-sm font-bold shrink-0">
                                  {(name[0] || "?").toUpperCase()}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap mb-0.5">
                                    <span className="text-micro px-2 py-0.5 rounded-full font-bold uppercase tracking-wide bg-primary/10 text-primary dark:bg-primary/10 dark:text-primary">Live Chat Ticket</span>
                                    <span className={`text-micro px-2.5 py-0.5 rounded-full font-bold uppercase tracking-wide ${
                                      ticketStatus === "resolved" ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                                      : ticketStatus === "pending" ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400"
                                      : ticketStatus === "reopened" ? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400"
                                      : "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400"
                                    }`}>{ticketStatus}</span>
                                    {room.unreadCount > 0 && (
                                      <span className="text-micro px-2 py-0.5 rounded-full font-bold bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400">{room.unreadCount} unread</span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <p className="text-sm font-semibold truncate">{name}</p>
                                    {room.userId && (
                                      <button onClick={(e) => { e.stopPropagation(); navigateToUser(room.userId); }} className="text-micro text-primary hover:underline shrink-0" data-testid={`admin-ticket-profile-${room.id}`}>Profile →</button>
                                    )}
                                  </div>
                                  {room.email && <p className="text-xs text-muted-foreground truncate">{room.email}</p>}
                                  {lastMsg && <p className="text-xs text-muted-foreground truncate mt-1 italic">"{lastMsg}"</p>}
                                  {room.updatedAt && <p className="text-micro text-muted-foreground/60 mt-0.5">{format(new Date(room.updatedAt), "MMM d, yyyy · h:mm a")}</p>}
                                </div>
                              </div>
                              <div className="flex flex-col gap-1.5 shrink-0">
                                <Button size="sm" variant="outline" className="text-xs h-7 px-3" onClick={() => { openUserChat(room); }} data-testid={`admin-open-chat-${room.id}`}>
                                  <MessageCircle className="w-3 h-3 mr-1" />Open Chat
                                </Button>
                              </div>
                            </div>
                            {/* Status update row */}
                            <div className="flex gap-1.5 mt-3 pt-3 border-t border-border/40 flex-wrap">
                              <span className="text-xs text-muted-foreground self-center mr-1">Set status:</span>
                              {(["open", "pending", "reopened", "resolved"] as const).map(s => (
                                <Button
                                  key={s}
                                  size="sm"
                                  variant={ticketStatus === s ? "default" : "outline"}
                                  className={`h-6 px-2.5 text-caption ${s === "reopened" && ticketStatus !== "reopened" ? "border-orange-300 text-orange-700 hover:bg-orange-50 dark:text-orange-400" : ""}`}
                                  onClick={() => chatRoomStatusMutation.mutate({ roomId: room.id, status: s })}
                                  disabled={chatRoomStatusMutation.isPending}
                                  data-testid={`admin-chat-status-${s}-${room.id}`}
                                >
                                  {s === "open" ? <><Clock className="w-3 h-3 mr-1" />Open</>
                                   : s === "pending" ? <><RotateCcw className="w-3 h-3 mr-1" />Pending</>
                                   : s === "reopened" ? <><AlertCircle className="w-3 h-3 mr-1" />Reopened</>
                                   : <><CheckCircle2 className="w-3 h-3 mr-1" />Resolved</>}
                                </Button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}

        {tab === "admin-members" && (
          isSuperAdmin ? (
            <div className="space-y-4">
              {/* Admin Profile Settings — available to all admins */}
              <AdminProfilePanel user={user} />

              {/* Current Admins List */}
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
                <div className="p-5 border-b border-border/50">
                  <h2 className="font-bold text-base">Current Administrators</h2>
                </div>
                <div className="divide-y divide-border/50 max-h-[400px] overflow-y-auto">
                  {usersLoading ? (
                    [1,2,3].map(i => <div key={i} className="flex items-center gap-3 p-4"><Skeleton className="w-10 h-10 rounded-full" /><div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-32" /><Skeleton className="h-3 w-48" /></div><Skeleton className="h-9 w-24 rounded-lg" /></div>)
                  ) : adminUsers.length === 0 ? (
                    <div className="py-12 text-center text-muted-foreground"><Users className="w-10 h-10 mx-auto mb-3 opacity-30" />No admins available</div>
                  ) : (
                    adminUsers.map((u: any) => {
                      const isSA = u.id === SUPER_ADMIN_ID;
                      const canRevoke = isSA ? false : adminUsers.filter(a => a.isSuperAdmin).length > 0;
                      return (
                        <div key={u.id} className="flex items-center gap-3 p-4 hover:bg-muted/30 transition-colors">
                          <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm shrink-0">
                            {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <p className="text-sm font-semibold truncate">{u.firstName || "—"} {u.lastName || ""}</p>
                              {isSA && <Crown className="w-3.5 h-3.5 text-yellow-500 shrink-0" />}
                              {!isSA && <ShieldCheck className="w-3.5 h-3.5 text-primary shrink-0" />}
                            </div>
                            <p className="text-xs text-muted-foreground truncate">{u.email || "No email"}</p>
                          </div>
                          {!isSA && (
                            <button
                              onClick={() => { setSelectedUserForAdmin(u); setAdminAction("revoke"); setShowAdminConfirm(true); }}
                              disabled={roleMutation.isPending || !canRevoke}
                              className="px-4 py-2 rounded-lg text-xs font-semibold transition-colors shrink-0 bg-red-100 text-red-700 hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
                              data-testid={`btn-admin-toggle-${u.id}`}
                              title={!canRevoke ? "Cannot revoke: at least one super admin must remain" : ""}
                            >
                              Revoke
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* ── Invite New Admin ── */}
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="p-5 border-b border-border/50">
                  <h2 className="font-bold text-base">Invite New Admin</h2>
                  <p className="text-xs text-muted-foreground mt-1">Send a secure invite link via email. The recipient sets their own password.</p>
                </div>
                <div className="p-5 space-y-3">
                  <form onSubmit={handleSendInvite} className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1">
                      <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                      <input
                        type="email"
                        required
                        value={inviteEmail}
                        onChange={e => { setInviteEmail(e.target.value); setInviteError(""); setInviteSuccess(""); }}
                        placeholder="colleague@example.com"
                        className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                        data-testid="input-invite-email"
                      />
                    </div>
                    <select
                      value={inviteRole}
                      onChange={e => setInviteRole(e.target.value as "admin" | "super_admin")}
                      className="px-3 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0"
                      data-testid="select-invite-role"
                    >
                      <option value="admin">Admin</option>
                      <option value="super_admin">Super Admin</option>
                      <option value="finance_admin">Finance Admin</option>
                      <option value="support_admin">Support Admin</option>
                      <option value="card_admin">Card Admin</option>
                    </select>
                    <button
                      type="submit"
                      disabled={inviteLoading || !inviteEmail}
                      className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors shrink-0"
                      data-testid="button-send-invite"
                    >
                      {inviteLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                      {inviteLoading ? "Sending…" : "Send Invite"}
                    </button>
                  </form>
                  {inviteSuccess && <p className="text-xs text-green-600 font-medium flex items-center gap-1.5"><CheckCircle2 className="w-3.5 h-3.5" />{inviteSuccess}</p>}
                  {inviteError && <p className="text-xs text-red-600 font-medium flex items-center gap-1.5"><AlertCircle className="w-3.5 h-3.5" />{inviteError}</p>}
                </div>

                {/* Pending invitations list */}
                {adminInvitesList.filter(i => !i.usedAt && new Date(i.expiresAt) > new Date()).length > 0 && (
                  <div className="border-t border-border/50">
                    <div className="px-5 py-3 border-b border-border/30">
                      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Pending Invitations</p>
                    </div>
                    <div className="divide-y divide-border/40">
                      {adminInvitesList.filter(i => !i.usedAt && new Date(i.expiresAt) > new Date()).map((inv: any) => (
                        <div key={inv.id} className="flex items-center gap-3 px-5 py-3">
                          <div className="w-8 h-8 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                            <Mail className="w-4 h-4 text-amber-600" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium truncate">{inv.email}</p>
                            <p className="text-xs text-muted-foreground">
                              {inv.role === "super_admin" ? "Super Admin" : inv.role === "finance_admin" ? "Finance Admin" : inv.role === "support_admin" ? "Support Admin" : inv.role === "card_admin" ? "Card Admin" : "Admin"} · expires {new Date(inv.expiresAt).toLocaleDateString()}
                            </p>
                          </div>
                          <button
                            onClick={() => revokeInviteMutation.mutate(inv.id)}
                            disabled={revokeInviteMutation.isPending}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-100 text-red-700 hover:bg-red-200 transition-colors disabled:opacity-50"
                            data-testid={`btn-revoke-invite-${inv.id}`}
                          >
                            Revoke
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Search for User to Grant Admin */}
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="p-5 border-b border-border/50">
                  <h2 className="font-bold text-base mb-3">Grant Admin to Existing User</h2>
                  <p className="text-xs text-muted-foreground mb-3">Search by email to find and grant admin access</p>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <input value={adminMembersSearch} onChange={e => setAdminMembersSearch(e.target.value)} placeholder="Enter email address..." className="w-full pl-9 pr-9 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" data-testid="input-admin-member-search" />
                    {adminMembersSearch && <button onClick={() => setAdminMembersSearch("")} className="absolute right-3 top-1/2 -translate-y-1/2"><X className="w-4 h-4 text-muted-foreground" /></button>}
                  </div>
                </div>

                <div className="divide-y divide-border/50">
                  {usersLoading ? (
                    <div className="flex items-center gap-3 p-4"><Skeleton className="w-10 h-10 rounded-full" /><div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-32" /><Skeleton className="h-3 w-48" /></div><Skeleton className="h-9 w-24 rounded-lg" /></div>
                  ) : !adminMembersSearch ? (
                    <div className="py-12 text-center text-muted-foreground"><Search className="w-10 h-10 mx-auto mb-3 opacity-30" />Enter an email to search</div>
                  ) : !adminMembersSearchResult ? (
                    <div className="py-12 text-center text-muted-foreground"><AlertCircle className="w-10 h-10 mx-auto mb-3 opacity-30" />No user found with that email</div>
                  ) : (
                    (() => {
                      const u = adminMembersSearchResult;
                      const isUserAdmin = u.isAdmin || u.id === SUPER_ADMIN_ID;
                      return (
                        <div className="flex items-center gap-3 p-4 hover:bg-muted/30 transition-colors">
                          <div className="w-10 h-10 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm shrink-0">
                            {(u.firstName?.[0] || u.email?.[0] || "?").toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold truncate">{u.firstName || "—"} {u.lastName || ""}</p>
                            <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                          </div>
                          <button
                            onClick={() => { setSelectedUserForAdmin(u); setAdminAction("grant"); setShowAdminConfirm(true); }}
                            disabled={roleMutation.isPending || isUserAdmin}
                            className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors shrink-0 ${isUserAdmin ? "bg-gray-100 text-gray-500 cursor-not-allowed" : "bg-primary/10 text-primary hover:bg-primary/20"}`}
                            data-testid={`btn-admin-search-grant-${u.id}`}
                            title={isUserAdmin ? "User is already an admin" : ""}
                          >
                            {isUserAdmin ? "Already Admin" : "Grant Admin"}
                          </button>
                        </div>
                      );
                    })()
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Non-super-admins can still manage their own profile */}
              <AdminProfilePanel user={user} />
              <div className="bg-muted/40 border border-border/50 rounded-2xl p-5 flex items-start gap-4">
                <div className="w-10 h-10 rounded-xl bg-amber-100 flex items-center justify-center shrink-0">
                  <Shield className="w-5 h-5 text-amber-600" />
                </div>
                <div>
                  <p className="font-semibold text-sm">Admin Role Management is Super Admin Only</p>
                  <p className="text-xs text-muted-foreground mt-0.5">Only the Super Admin can invite, grant, or revoke admin roles. Contact your Super Admin to manage team access.</p>
                </div>
              </div>
            </div>
          )
        )}

        {tab === "chat" && (
          <div className="bg-card border border-border/60 rounded-2xl overflow-hidden flex flex-col h-[calc(100vh-200px)] lg:h-[600px]">
            <div className="flex gap-0 flex-1 min-h-0">
              {/* Rooms list */}
              <div className={`${selectedRoom && showMobileChat ? "hidden" : "flex"} flex-col w-full lg:w-72 lg:shrink-0 border-r border-border/60 lg:border-r`}>
                <div className="flex items-center justify-between px-4 py-3 border-b border-border/50 shrink-0">
                  <div className="flex items-center gap-2">
                    <MessageCircle className="w-4 h-4 text-primary" />
                    <span className="font-bold text-sm">Conversations</span>
                    {totalUnread > 0 && <span className="w-5 h-5 bg-red-500 text-white text-micro font-bold rounded-full flex items-center justify-center">{totalUnread}</span>}
                  </div>
                </div>
                <div className="flex-1 overflow-y-auto divide-y divide-border/40">
                  {chatRoomsList.filter(r => ["open", "pending", "reopened"].includes(r.status || "open")).length === 0 ? (
                    <div className="py-12 text-center text-sm text-muted-foreground"><MessageCircle className="w-8 h-8 mx-auto mb-2 opacity-30" />No active conversations</div>
                  ) : chatRoomsList.filter(r => ["open", "pending", "reopened"].includes(r.status || "open")).map(room => {
                    const name = room.firstName ? `${room.firstName} ${room.lastName || ""}`.trim() : room.email || `User #${room.userId.slice(-4)}`;
                    const isSelected = selectedRoom?.id === room.id;
                    return (
                      <button key={room.id} onClick={() => openRoom(room)} data-testid={`admin-chat-room-${room.id}`} className={`w-full flex items-start gap-3 px-4 py-3.5 text-left transition-colors ${isSelected ? "bg-primary/10 border-l-2 border-l-primary" : "hover:bg-muted/60"}`}>
                        <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0 mt-0.5">
                          {(name[0] || "?").toUpperCase()}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-1">
                            <p className={`text-sm truncate font-semibold ${isSelected ? "text-primary" : "text-foreground"}`}>{name}</p>
                            <div className="flex items-center gap-1 shrink-0">
                              {room.status === "reopened" && <span className="text-micro px-1.5 py-0.5 rounded-full font-bold bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400">REOPENED</span>}
                              {room.unreadCount > 0 && <span className="w-5 h-5 bg-red-500 text-white text-micro font-bold rounded-full flex items-center justify-center">{room.unreadCount}</span>}
                            </div>
                          </div>
                          <p className="text-caption text-muted-foreground truncate mt-0.5">
                            {room.lastMessage ? (typeof room.lastMessage === 'string' ? room.lastMessage : (room.lastMessage as any).message) : "No messages yet"}
                          </p>
                          {room.updatedAt && (
                            <p className="text-micro text-muted-foreground/60 mt-0.5">
                              {format(new Date(room.updatedAt), "MMM d · h:mm a")}
                            </p>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Chat window */}
              <div className={`${selectedRoom && showMobileChat ? "flex" : "hidden lg:flex"} flex-1 flex-col min-w-0 border-l border-border/60`}>
                {!selectedRoom ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground">
                    <MessageCircle className="w-12 h-12 mb-3 opacity-30" />
                    <p>Select a conversation to start chatting</p>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between px-4 py-3 border-b border-border/50 shrink-0 gap-2 flex-wrap">
                      <div className="flex items-center gap-3 min-w-0">
                        <button onClick={() => setSelectedRoom(null)} className="lg:hidden p-1.5 hover:bg-muted rounded-lg shrink-0" data-testid="admin-chat-back">
                          <ChevronLeft className="w-5 h-5" />
                        </button>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="font-semibold truncate text-sm">
                              {selectedRoom.firstName
                                ? `${selectedRoom.firstName} ${selectedRoom.lastName || ""}`.trim()
                                : selectedRoom.email || `User #${selectedRoom.userId?.slice(-4)}`}
                            </p>
                            {selectedRoom.userId && (
                              <button
                                onClick={() => navigateToUser(selectedRoom.userId)}
                                className="text-micro text-primary hover:underline shrink-0"
                                data-testid={`admin-chat-view-profile-${selectedRoom.id}`}
                              >
                                View profile →
                              </button>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <span className={`text-micro px-2 py-0.5 rounded-full font-bold uppercase tracking-wide ${
                              selectedRoom.status === "resolved" ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                              : selectedRoom.status === "pending" ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400"
                              : selectedRoom.status === "reopened" ? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400"
                              : "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400"
                            }`}>{selectedRoom.status || "open"}</span>
                          </div>
                        </div>
                      </div>
                      <div className="flex gap-1 shrink-0 flex-wrap justify-end">
                        {(["open", "pending", "resolved"] as const).map(s => (
                          <Button
                            key={s}
                            size="sm"
                            variant={(selectedRoom.status || "open") === s ? "default" : "outline"}
                            className="h-7 px-2.5 text-caption"
                            onClick={() => chatRoomStatusMutation.mutate({ roomId: selectedRoom.id, status: s })}
                            disabled={chatRoomStatusMutation.isPending}
                            data-testid={`admin-chat-header-status-${s}`}
                          >
                            {s === "open" ? <><Clock className="w-3 h-3 mr-1" />Open</>
                              : s === "pending" ? <><RotateCcw className="w-3 h-3 mr-1" />Pending</>
                              : <><CheckCircle2 className="w-3 h-3 mr-1" />Resolve</>}
                          </Button>
                        ))}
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
                        <div key={msg.id} className={`flex gap-2 ${msg.isAdmin ? "flex-row-reverse" : ""}`} data-testid={`admin-chat-msg-${msg.id}`}>
                          <div className={`px-3 py-2 rounded-lg max-w-xs break-words ${msg.isAdmin ? "bg-primary text-primary-foreground" : "bg-muted"}`}>
                            <p className="text-sm">{msg.message}</p>
                            <p className="text-xs opacity-70 mt-1">{format(new Date(msg.createdAt), "HH:mm")}</p>
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="p-4 border-t border-border/50 flex gap-2 shrink-0">
                      <Input placeholder="Type..." value={chatInput} onChange={(e) => { setChatInput(e.target.value); chatSendTyping(selectedRoom.id); }} onKeyPress={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleAdminSend(); } }} className="bg-muted" data-testid="admin-chat-input" />
                      <Button size="icon" onClick={handleAdminSend} disabled={!chatInput.trim()} data-testid="admin-chat-send"><Send className="w-4 h-4" /></Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ── Kill Switches / Controls Tab ── */}
        {tab === "controls" && (
          <div className="space-y-8">
            {/* Header */}
            <div>
              <h2 className="text-lg font-bold text-foreground">System Controls</h2>
              <p className="text-sm text-muted-foreground mt-1">Manage live service toggles and financial parameters. Changes apply instantly.</p>
            </div>

            {controlsLoading ? (
              <div className="space-y-3">{[...Array(8)].map((_, i) => <Skeleton key={i} className="h-[72px] rounded-2xl" />)}</div>
            ) : (() => {
              const boolCtrls = (controls ?? []).filter((c: any) => c.value === "true" || c.value === "false");
              const numCtrls = (controls ?? []).filter((c: any) => c.value !== "true" && c.value !== "false");

              const ctrlLabel: Record<string, string> = {
                transfers_enabled: "Bank Transfers",
                airtime_enabled: "Airtime Topup",
                data_enabled: "Data Bundles",
                electricity_enabled: "Electricity Bills",
                cable_enabled: "Cable TV",
                virtual_cards_enabled: "Virtual Cards",
                vault_enabled: "Vault / Savings",
                wallet_funding_enabled: "Wallet Funding",
                maintenance_mode: "Maintenance Mode",
              };
              const ctrlDesc: Record<string, string> = {
                transfers_enabled: "Allow users to send money to bank accounts",
                airtime_enabled: "Enable airtime purchase for all networks",
                data_enabled: "Enable data bundle purchases",
                electricity_enabled: "Enable electricity bill payments",
                cable_enabled: "Enable DSTV, GOtv, Startimes payments",
                virtual_cards_enabled: "Allow users to create & fund virtual cards",
                vault_enabled: "Enable the savings vault feature",
                wallet_funding_enabled: "Allow users to add funds to wallet",
                maintenance_mode: "Take the entire app offline for maintenance",
                max_daily_transfer_ngn: "Maximum total transfers per user per day (₦)",
                max_single_transfer_ngn: "Maximum single transfer amount (₦)",
                min_transfer_ngn: "Minimum transfer amount (₦)",
                max_add_funds_daily_ngn: "Maximum wallet funding per user per day (₦)",
                float_alert_threshold_usd: "Alert threshold for card provider float (USD)",
                // Per-amount transfer pricing lives in the Pricing Tiers table.
                // This flat rate is only the fallback when no tier matches.
                outbound_fee_flat_rate: "Fallback bank transfer fee when no pricing tier matches (₦)",
                inbound_fee_enabled: "Charge a fee on wallet deposits",
                inbound_fee_type: "Deposit fee model: 'flat' or 'percentage'",
                inbound_flat_rate: "Deposit fee when model is flat (₦)",
                inbound_percentage_rate: "Deposit fee when model is percentage (%)",
                inbound_cap: "Maximum deposit fee, 0 = uncapped (₦)",
                vas_convenience_fee_enabled: "Charge a convenience fee on electricity & cable",
                utility_convenience_fee: "Electricity/cable convenience fee (₦)",
                absorb_kyc_costs: "Platform pays BVN/NIN lookup costs instead of the user",
                kyc_lookup_fee: "BVN/NIN lookup fee charged when not absorbed (₦)",
                airtime_commission_percent: "Airtime margin — user is billed face value minus this (%)",
                data_commission_percent: "Data margin — user is billed face value minus this (%)",
              };

              return (
                <div className="space-y-8">
                  {/* ── Service Toggles ── */}
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-3">Service Toggles</p>
                    <div className="grid gap-3">
                      {boolCtrls.map((ctrl: any) => {
                        const isOn = ctrl.value === "true";
                        const isMaintenance = ctrl.key === "maintenance_mode";
                        return (
                          <div
                            key={ctrl.key}
                            className={[
                              "flex items-center gap-4 px-5 py-4 rounded-2xl border transition-all",
                              isOn && !isMaintenance ? "bg-emerald-500/5 border-emerald-500/20" : "",
                              isMaintenance && isOn ? "bg-destructive/5 border-destructive/20" : "",
                              !isOn ? "bg-card border-border/50" : "",
                            ].join(" ")}
                            data-testid={`control-row-${ctrl.key}`}
                          >
                            {/* Status dot */}
                            <div className={["w-2 h-2 rounded-full shrink-0 mt-0.5", isOn && !isMaintenance ? "bg-emerald-500" : isMaintenance && isOn ? "bg-destructive" : "bg-muted-foreground/30"].join(" ")} />
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-semibold text-foreground">{ctrlLabel[ctrl.key] ?? ctrl.key}</p>
                              <p className="text-xs text-muted-foreground mt-0.5">{ctrlDesc[ctrl.key] ?? ctrl.description ?? ""}</p>
                            </div>
                            {/* Premium toggle switch */}
                            <button
                              role="switch"
                              aria-checked={isOn}
                              onClick={() => controlMutation.mutate({ key: ctrl.key, value: String(!isOn) })}
                              disabled={controlMutation.isPending}
                              className={[
                                "relative shrink-0 inline-flex h-6 w-11 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50",
                                isOn && !isMaintenance ? "bg-emerald-500" : isMaintenance && isOn ? "bg-destructive" : "bg-muted-foreground/25",
                              ].join(" ")}
                              data-testid={`toggle-${ctrl.key}`}
                            >
                              <span className={["pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-md ring-0 transition-transform duration-200 ease-in-out", isOn ? "translate-x-5" : "translate-x-0"].join(" ")} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* ── Financial Parameters ── */}
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-3">Financial Parameters</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {numCtrls.filter((c: any) => c.key !== "maintenance_message").map((ctrl: any) => (
                        <div key={ctrl.key} className="bg-card border border-border/60 rounded-2xl p-4" data-testid={`control-row-${ctrl.key}`}>
                          <p className="text-sm font-semibold text-foreground">{ctrlLabel[ctrl.key] ?? ctrl.key.replace(/_/g, " ")}</p>
                          <p className="text-xs text-muted-foreground mt-0.5 mb-3">{ctrlDesc[ctrl.key] ?? ctrl.description ?? ""}</p>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              key={ctrl.value}
                              defaultValue={ctrl.value}
                              onBlur={(e) => { if (e.target.value !== ctrl.value) controlMutation.mutate({ key: ctrl.key, value: e.target.value }); }}
                              className="flex-1 border border-border rounded-xl px-3 py-2 text-sm bg-muted text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                              data-testid={`input-${ctrl.key}`}
                            />
                            <button
                              onClick={(e) => {
                                const inp = (e.currentTarget.previousElementSibling as HTMLInputElement);
                                controlMutation.mutate({ key: ctrl.key, value: inp.value });
                              }}
                              disabled={controlMutation.isPending}
                              className="px-3 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition-colors disabled:opacity-50"
                            >
                              Save
                            </button>
                          </div>
                          {ctrl.updatedAt && <p className="text-micro text-muted-foreground mt-2">Last updated {format(new Date(ctrl.updatedAt), "MMM d, HH:mm")}</p>}
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* ── Maintenance Message ── */}
                  {numCtrls.find((c: any) => c.key === "maintenance_message") && (() => {
                    const mc = numCtrls.find((c: any) => c.key === "maintenance_message");
                    return (
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-3">Maintenance Message</p>
                        <div className="bg-card border border-border/60 rounded-2xl p-4">
                          <p className="text-xs text-muted-foreground mb-2">Shown to users when maintenance mode is active</p>
                          <textarea
                            key={mc.value}
                            defaultValue={mc.value}
                            rows={3}
                            onBlur={(e) => { if (e.target.value !== mc.value) controlMutation.mutate({ key: mc.key, value: e.target.value }); }}
                            className="w-full border border-border rounded-xl px-3 py-2 text-sm bg-muted text-foreground resize-none focus:outline-none focus:ring-2 focus:ring-ring"
                          />
                        </div>
                      </div>
                    );
                  })()}
                </div>
              );
            })()}

            {/* ── Velocity Limits (Super Admin only) ── */}
            {isSuperAdmin && <VelocityLimitsPanel />}
            {isSuperAdmin && <ReconciliationPanel />}
          </div>
        )}

        {/* ── Card Management & Compliance Tab ── */}
        {tab === "cards" && (
          <div className="space-y-6">
            {/* Header */}
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-foreground">{isSuperAdmin ? "Card Management & Compliance" : "Card Support Console"}</h2>
                <p className="text-sm text-muted-foreground">PCI DSS compliant — search by User ID, Transaction ID, or RRN only. Card credentials never displayed.</p>
              </div>
              <div className="flex items-center gap-2 px-3 py-1.5 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl">
                <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <p className="text-micro font-semibold text-amber-700 dark:text-amber-300">PCI DSS Compliant</p>
              </div>
            </div>

            {/* ── PCI DSS Compliant Search ── */}
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
              <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
                <Search className="w-4 h-4 text-muted-foreground" />
                <h3 className="font-bold text-sm">Complaint / Transaction Lookup</h3>
                <span className="text-micro px-2 py-0.5 bg-blue-100 text-blue-700 rounded-full font-semibold ml-auto">No raw card number search</span>
              </div>
              <div className="p-5 space-y-3">
                <div className="flex gap-2 flex-wrap">
                  {(["userId", "txId", "rrn"] as const).map(t => (
                    <button key={t} onClick={() => setCardSearchType(t)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${cardSearchType === t ? "bg-primary text-primary-foreground border-primary" : "bg-background border-border hover:bg-muted"}`}
                      data-testid={`btn-search-type-${t}`}>
                      {t === "userId" ? "By User ID" : t === "txId" ? "By Transaction ID" : "By RRN / Provider Ref"}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={cardSearchQuery}
                    onChange={e => setCardSearchQuery(e.target.value)}
                    placeholder={cardSearchType === "userId" ? "Enter user ID…" : cardSearchType === "txId" ? "Enter system transaction ID…" : "Enter RRN or aggregator reference…"}
                    className="flex-1 px-3 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                    data-testid="input-card-search"
                    onKeyDown={e => { if (e.key === "Enter" && cardSearchQuery.trim()) { setCardSearchTriggered(cardSearchQuery.trim()); setCardSearchTypeTriggered(cardSearchType); } }}
                  />
                  <button
                    onClick={() => { if (cardSearchQuery.trim()) { setCardSearchTriggered(cardSearchQuery.trim()); setCardSearchTypeTriggered(cardSearchType); } }}
                    disabled={!cardSearchQuery.trim() || cardSearchLoading}
                    className="px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 disabled:opacity-50 transition-colors flex items-center gap-2"
                    data-testid="btn-card-search"
                  >
                    {cardSearchLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                    Search
                  </button>
                  {cardSearchTriggered && (
                    <button onClick={() => { setCardSearchTriggered(""); setCardSearchQuery(""); }} className="px-3 py-2.5 rounded-xl border border-border text-sm hover:bg-muted transition-colors" data-testid="btn-card-search-clear">
                      Clear
                    </button>
                  )}
                </div>

                {/* Search Results */}
                {cardSearchTriggered && (
                  <div className="space-y-4 pt-2 border-t border-border/40">
                    {cardSearchLoading ? (
                      <div className="space-y-2">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-14 rounded-xl" />)}</div>
                    ) : !cardSearchResults ? null : (
                      <>
                        {/* Masked Card Details — PCI DSS: BIN + ****** + last 4 */}
                        {cardSearchResults.cards.length > 0 && (
                          <div>
                            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">Card Details (PCI Masked)</p>
                            <div className="grid gap-2">
                              {cardSearchResults.cards.map((card: any) => (
                                <div key={card.id} className="bg-muted/40 border border-border/60 rounded-xl px-4 py-3 flex items-center gap-3" data-testid={`card-result-${card.id}`}>
                                  <CreditCard className={`w-5 h-5 shrink-0 ${card.status === "frozen" ? "text-blue-500" : "text-green-500"}`} />
                                  <div className="flex-1 min-w-0">
                                    <p className="text-xs font-semibold font-mono tracking-wide">{card.maskedNumber}</p>
                                    <p className="text-micro text-muted-foreground">{card.currency} · {card.cardType} · Exp {card.expiryMonth}/{card.expiryYear} · {card.nameOnCard}</p>
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs font-semibold">{card.currency === "USD" ? "$" : "₦"}{parseFloat(card.balance || "0").toFixed(2)}</span>
                                    <span className={`text-micro px-2 py-0.5 rounded-full font-semibold ${card.status === "frozen" ? "bg-blue-100 text-blue-700" : card.status === "active" ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700"}`}>
                                      {card.status.toUpperCase()}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Transaction Log */}
                        <div>
                          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">Transaction Log ({cardSearchResults.transactions.length})</p>
                          {cardSearchResults.transactions.length === 0 ? (
                            <div className="text-center py-6 text-sm text-muted-foreground border border-dashed rounded-xl">No transactions found.</div>
                          ) : (
                            <div className="space-y-2 max-h-72 overflow-y-auto">
                              {cardSearchResults.transactions.map((tx: any) => (
                                <div key={tx.id} className="bg-card border border-border/60 rounded-xl px-4 py-3 flex items-center gap-3" data-testid={`card-tx-result-${tx.id}`}>
                                  <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 text-xs font-bold ${tx.type === "CREDIT" ? "bg-green-100 text-green-700" : tx.type === "REVERSAL" ? "bg-purple-100 text-purple-700" : "bg-red-100 text-red-700"}`}>
                                    {tx.type === "CREDIT" ? "+" : tx.type === "REVERSAL" ? "↩" : "−"}
                                  </div>
                                  <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <p className="text-xs font-semibold truncate">{tx.description || tx.type}</p>
                                      <span className="text-micro px-1.5 py-0.5 bg-muted rounded font-mono">#{tx.id}</span>
                                    </div>
                                    <div className="flex items-center gap-3 mt-0.5">
                                      <p className="text-micro text-muted-foreground">{tx.createdAt ? format(new Date(tx.createdAt), "MMM d, HH:mm") : "—"}</p>
                                      {tx.providerRef && <p className="text-micro font-mono text-muted-foreground">RRN: {tx.providerRef}</p>}
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-2 shrink-0">
                                    <div className="text-right">
                                      <p className="text-sm font-bold">{tx.currency === "USD" ? "$" : "₦"}{parseFloat(tx.amount).toFixed(2)}</p>
                                      <p className={`text-micro font-semibold ${tx.status === "SUCCESS" ? "text-green-600" : tx.status === "PENDING" ? "text-amber-600" : "text-red-600"}`}>{tx.status}</p>
                                    </div>
                                    <div className="flex flex-col gap-1">
                                      <button
                                        onClick={() => { setChargebackTxId(tx.id); setChargebackCardId(tx.cardId); setChargebackUserId(tx.userId); setChargebackRrn(tx.providerRef || ""); setShowChargebackDialog(true); }}
                                        className="px-2 py-1 rounded-lg text-micro font-semibold bg-amber-100 text-amber-700 hover:bg-amber-200 transition-colors whitespace-nowrap"
                                        data-testid={`btn-chargeback-${tx.id}`}
                                      >
                                        Dispute
                                      </button>
                                      {(isSuperAdmin || user?.isFinanceAdmin) && tx.type === "DEBIT" && tx.status === "SUCCESS" && (
                                        <button
                                          onClick={() => { setReversalTxTarget(tx); setShowReversalConfirm(true); }}
                                          className="px-2 py-1 rounded-lg text-micro font-semibold bg-purple-100 text-purple-700 hover:bg-purple-200 transition-colors whitespace-nowrap"
                                          data-testid={`btn-reverse-${tx.id}`}
                                        >
                                          Reverse
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* Existing Disputes for this user */}
                        {cardSearchResults.disputes.length > 0 && (
                          <div>
                            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">Existing Disputes</p>
                            <div className="space-y-2">
                              {cardSearchResults.disputes.map((d: any) => (
                                <div key={d.id} className="bg-amber-50 border border-amber-200/60 rounded-xl px-4 py-3 flex items-center gap-3" data-testid={`dispute-search-${d.id}`}>
                                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                                  <div className="flex-1 min-w-0">
                                    <p className="text-xs font-semibold truncate">{d.reason}</p>
                                    <p className="text-micro text-muted-foreground">Tx#{d.txId} · RRN: {d.rrn || "—"} · by {d.adminEmail || d.adminId}</p>
                                  </div>
                                  <span className={`text-micro px-2 py-0.5 rounded-full font-semibold shrink-0 ${d.status === "RESOLVED" ? "bg-green-100 text-green-700" : d.status === "INVESTIGATING" ? "bg-blue-100 text-blue-700" : d.status === "REJECTED" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-700"}`}>
                                    {d.status}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* ── Chargeback Disputes List ── */}
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
              <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3 flex-wrap">
                <AlertCircle className="w-4 h-4 text-amber-500" />
                <h3 className="font-bold text-sm">Chargeback Disputes</h3>
                <div className="flex gap-1.5 ml-auto flex-wrap">
                  {["ALL", "OPEN", "INVESTIGATING", "RESOLVED", "REJECTED"].map(s => (
                    <button key={s} onClick={() => setCardDisputeFilter(s)}
                      className={`px-2.5 py-1 rounded-lg text-micro font-semibold border transition-colors ${cardDisputeFilter === s ? "bg-primary text-primary-foreground border-primary" : "bg-background border-border hover:bg-muted"}`}
                      data-testid={`filter-dispute-${s}`}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
              <div className="p-4">
                {cardDisputesLoading ? (
                  <div className="space-y-2">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
                ) : !cardDisputesData || cardDisputesData.length === 0 ? (
                  <div className="text-center py-10 text-sm text-muted-foreground border border-dashed rounded-xl">
                    <AlertCircle className="w-8 h-8 mx-auto mb-2 opacity-30" />
                    No {cardDisputeFilter !== "ALL" ? cardDisputeFilter.toLowerCase() : ""} disputes found.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {cardDisputesData.map((d: any) => (
                      <div key={d.id} className="border border-border/60 rounded-xl px-4 py-3 space-y-2" data-testid={`dispute-item-${d.id}`}>
                        <div className="flex items-start gap-3">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <p className="text-xs font-bold">Dispute #{d.id}</p>
                              {d.txId && <span className="text-micro font-mono bg-muted px-1.5 py-0.5 rounded">Tx#{d.txId}</span>}
                              {d.rrn && <span className="text-micro font-mono bg-blue-50 text-blue-700 px-1.5 py-0.5 rounded">RRN: {d.rrn}</span>}
                            </div>
                            <p className="text-xs text-muted-foreground mt-0.5 truncate">{d.reason}</p>
                            <p className="text-micro text-muted-foreground">User: {d.userId} · by {d.adminEmail || d.adminId} · {d.createdAt ? format(new Date(d.createdAt), "MMM d, yyyy HH:mm") : "—"}</p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className={`text-micro px-2 py-0.5 rounded-full font-semibold ${d.status === "RESOLVED" ? "bg-green-100 text-green-700" : d.status === "INVESTIGATING" ? "bg-blue-100 text-blue-700" : d.status === "REJECTED" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-700"}`}>
                              {d.status}
                            </span>
                          </div>
                        </div>
                        {d.notes && <p className="text-micro bg-muted/60 rounded-lg px-3 py-2 text-muted-foreground">{d.notes}</p>}
                        <div className="flex gap-1.5 flex-wrap">
                          {d.status === "OPEN" && <button onClick={() => updateTxDisputeMutation.mutate({ id: d.id, status: "INVESTIGATING", adminNotes: disputeAdminNotes })} className="px-2.5 py-1 rounded-lg text-micro font-semibold bg-blue-100 text-blue-700 hover:bg-blue-200 transition-colors" data-testid={`dispute-investigate-${d.id}`}>Mark Investigating</button>}
                          {d.status !== "RESOLVED" && <button onClick={() => updateTxDisputeMutation.mutate({ id: d.id, status: "RESOLVED", adminNotes: disputeAdminNotes })} className="px-2.5 py-1 rounded-lg text-micro font-semibold bg-green-100 text-green-700 hover:bg-green-200 transition-colors" data-testid={`dispute-resolve-${d.id}`}>Mark Resolved</button>}
                          {d.status === "OPEN" && <button onClick={() => updateTxDisputeMutation.mutate({ id: d.id, status: "REJECTED", adminNotes: disputeAdminNotes })} className="px-2.5 py-1 rounded-lg text-micro font-semibold bg-red-100 text-red-700 hover:bg-red-200 transition-colors" data-testid={`dispute-reject-${d.id}`}>Reject</button>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* ── Super Admin: Card System Settings ── */}
            {isSuperAdmin && (
              <>
                <div className="border-t border-border/50 pt-2">
                  <h3 className="font-bold text-base mb-4">Card System Settings</h3>
                </div>
                {cardSettingsLoading ? (
                  <div className="space-y-3">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-20 rounded-2xl" />)}</div>
                ) : (
                  <div className="grid gap-3">
                    {(cardSettingsData ?? []).map((setting: any) => {
                      const isBool = setting.value === "true" || setting.value === "false";
                      const boolVal = setting.value === "true";
                      const labelMap: Record<string, string> = {
                        fx_base_rate: "NGN/USD Base Exchange Rate",
                        fx_markup_rate: "FX Markup Rate (spread)",
                        card_creation_fee_ngn: "NGN Card Creation Fee (₦)",
                        usd_card_creation_fee: "USD Card Creation Fee (₦)",
                        is_card_system_enabled: "Card System Master Switch",
                      };
                      return (
                        <div key={setting.key} className="bg-card border border-border/60 rounded-2xl p-4 flex items-center gap-4" data-testid={`card-setting-${setting.key}`}>
                          <div className="flex-1 min-w-0">
                            <p className="font-semibold text-sm">{labelMap[setting.key] || setting.key}</p>
                            <p className="text-xs text-muted-foreground font-mono mt-0.5">{setting.key}</p>
                            {setting.description && <p className="text-xs text-muted-foreground mt-0.5">{setting.description}</p>}
                            {setting.updatedAt && <p className="text-micro text-muted-foreground mt-1">Last updated: {format(new Date(setting.updatedAt), "MMM d, yyyy HH:mm")}</p>}
                          </div>
                          {isBool ? (
                            <button onClick={() => cardSettingMutation.mutate({ key: setting.key, value: String(!boolVal) })} disabled={cardSettingMutation.isPending} className="shrink-0" data-testid={`toggle-card-${setting.key}`}>
                              {boolVal ? <ToggleRight className="w-10 h-10 text-green-500" /> : <ToggleLeft className="w-10 h-10 text-red-400" />}
                            </button>
                          ) : (
                            <input type="number" step="any" defaultValue={setting.value}
                              onBlur={(e) => { if (e.target.value !== setting.value) cardSettingMutation.mutate({ key: setting.key, value: e.target.value }); }}
                              className="w-28 border border-border rounded-lg px-2 py-1.5 text-sm bg-muted text-center shrink-0"
                              data-testid={`input-card-${setting.key}`} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {/* ── Chargeback Initiation Dialog ── */}
            {showChargebackDialog && (
              <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={e => { if (e.target === e.currentTarget) setShowChargebackDialog(false); }}>
                <div className="bg-card border border-border rounded-2xl p-6 w-full max-w-md space-y-4 shadow-xl">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-amber-100 flex items-center justify-center">
                      <AlertCircle className="w-5 h-5 text-amber-600" />
                    </div>
                    <div>
                      <h3 className="font-bold">Initiate Chargeback Dispute Query</h3>
                      <p className="text-xs text-muted-foreground">This will be logged with your admin ID and the timestamp.</p>
                    </div>
                    <button onClick={() => setShowChargebackDialog(false)} className="ml-auto"><X className="w-4 h-4 text-muted-foreground" /></button>
                  </div>
                  <div className="space-y-3 text-sm">
                    <div className="bg-muted/60 rounded-xl p-3 space-y-1 font-mono text-xs">
                      {chargebackTxId && <p>Tx ID: <span className="font-bold">#{chargebackTxId}</span></p>}
                      {chargebackRrn && <p>RRN: <span className="font-bold">{chargebackRrn}</span></p>}
                      <p>User: <span className="font-bold">{chargebackUserId}</span></p>
                    </div>
                    <div>
                      <label className="text-xs font-semibold text-muted-foreground block mb-1">RRN / Aggregator Reference</label>
                      <input value={chargebackRrn} onChange={e => setChargebackRrn(e.target.value)} placeholder="e.g. 240601123456789" className="w-full px-3 py-2 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" data-testid="input-chargeback-rrn" />
                    </div>
                    <div>
                      <label className="text-xs font-semibold text-muted-foreground block mb-1">Dispute Reason <span className="text-red-500">*</span></label>
                      <textarea value={chargebackReason} onChange={e => setChargebackReason(e.target.value)} placeholder="Describe the complaint / error (e.g. 'User debited ₦5,000 for purchase but merchant claims no settlement received')" rows={3} className="w-full px-3 py-2 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 resize-none" data-testid="input-chargeback-reason" />
                    </div>
                  </div>
                  <div className="flex gap-2 pt-2">
                    <button onClick={() => setShowChargebackDialog(false)} className="flex-1 px-4 py-2.5 rounded-xl border border-border text-sm font-semibold hover:bg-muted transition-colors">Cancel</button>
                    <button
                      onClick={() => initiateChargebackMutation.mutate({ userId: chargebackUserId, cardId: chargebackCardId, txId: chargebackTxId, rrn: chargebackRrn, reason: chargebackReason })}
                      disabled={!chargebackReason.trim() || initiateChargebackMutation.isPending}
                      className="flex-1 px-4 py-2.5 rounded-xl bg-amber-600 text-white text-sm font-semibold hover:bg-amber-700 disabled:opacity-50 transition-colors flex items-center justify-center gap-2"
                      data-testid="btn-confirm-chargeback"
                    >
                      {initiateChargebackMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                      Log Dispute
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* ── Manual Reversal Confirm Dialog (Finance Admin / Super Admin only) ── */}
            {showReversalConfirm && reversalTxTarget && (
              <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={e => { if (e.target === e.currentTarget) { setShowReversalConfirm(false); setReversalTxTarget(null); } }}>
                <div className="bg-card border border-border rounded-2xl p-6 w-full max-w-md space-y-4 shadow-xl">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-purple-100 flex items-center justify-center">
                      <ArrowLeftRight className="w-5 h-5 text-purple-600" />
                    </div>
                    <div>
                      <h3 className="font-bold">Manual Wallet Reversal</h3>
                      <p className="text-xs text-muted-foreground">Finance Admin override — requires written justification.</p>
                    </div>
                    <button onClick={() => { setShowReversalConfirm(false); setReversalTxTarget(null); }} className="ml-auto"><X className="w-4 h-4 text-muted-foreground" /></button>
                  </div>
                  <div className="bg-purple-50 border border-purple-200 rounded-xl p-3 space-y-1 text-xs font-mono">
                    <p>Tx <span className="font-bold">#{reversalTxTarget.id}</span> · {reversalTxTarget.currency} <span className="font-bold">{parseFloat(reversalTxTarget.amount).toFixed(2)}</span></p>
                    <p>{reversalTxTarget.description}</p>
                    <p className="text-muted-foreground">{reversalTxTarget.providerRef ? `RRN: ${reversalTxTarget.providerRef}` : "No provider ref"}</p>
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-muted-foreground block mb-1">Reversal Justification <span className="text-red-500">*</span></label>
                    <textarea value={reversalReason} onChange={e => setReversalReason(e.target.value)} placeholder="e.g. 'Aggregator confirmed failed settlement — no funds received by merchant. Reversal authorised per ticket #REF-001'" rows={3} className="w-full px-3 py-2 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 resize-none" data-testid="input-reversal-reason" />
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => { setShowReversalConfirm(false); setReversalTxTarget(null); setReversalReason(""); }} className="flex-1 px-4 py-2.5 rounded-xl border border-border text-sm font-semibold hover:bg-muted transition-colors">Cancel</button>
                    <button
                      onClick={() => cardReversalMutation.mutate({ txId: reversalTxTarget.id, reason: reversalReason })}
                      disabled={!reversalReason.trim() || cardReversalMutation.isPending}
                      className="flex-1 px-4 py-2.5 rounded-xl bg-purple-600 text-white text-sm font-semibold hover:bg-purple-700 disabled:opacity-50 transition-colors flex items-center justify-center gap-2"
                      data-testid="btn-confirm-reversal"
                    >
                      {cardReversalMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                      Confirm Reversal
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── Marketing Banners Tab ── */}
        {tab === "banners" && (
          <BannersTab
            banners={banners}
            bannersLoading={bannersLoading}
            newBanner={newBanner}
            setNewBanner={setNewBanner}
            createBannerMutation={createBannerMutation}
            activateBannerMutation={activateBannerMutation}
            deactivateBannersMutation={deactivateBannersMutation}
            deleteBannerMutation={deleteBannerMutation}
          />
        )}

        {/* ── Revenue Analytics Tab ── */}
        {tab === "revenue" && (
          <TabErrorBoundary label="Revenue Analytics">
          <div className="space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
              <h2 className="text-lg font-bold text-foreground">Revenue Analytics</h2>
                <p className="text-sm text-muted-foreground">Transaction volume, fees, and service breakdown for the last 30 days.</p>
              </div>
              <Button
                variant="outline" size="sm"
                className="gap-1.5 text-xs shrink-0 rounded-lg mt-1"
                onClick={() => { const a = document.createElement("a"); a.href = `${API_BASE}/api/admin/export?type=revenue&days=30`; a.download = ""; document.body.appendChild(a); a.click(); document.body.removeChild(a); }}
                data-testid="btn-export-revenue-csv"
              >
                <FileDown className="w-3.5 h-3.5" /> Export CSV
              </Button>
            </div>

            {revenueLoading ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">{[...Array(4)].map((_, i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}</div>
                <Skeleton className="h-64 rounded-2xl" />
                <Skeleton className="h-48 rounded-2xl" />
              </div>
            ) : revenueAnalytics ? (
              <>
                {/* Summary cards */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  {[
                    { label: "30-Day Volume", value: `₦${(revenueAnalytics.summary.totalVolume / 1000).toFixed(1)}k`, icon: TrendingUp, color: "text-blue-500" },
                    { label: "Transactions", value: revenueAnalytics.summary.totalCount.toLocaleString(), icon: Activity, color: "text-green-500" },
                    { label: "Platform Fees", value: `₦${(revenueAnalytics.summary.totalRevenue / 1000).toFixed(2)}k`, icon: DollarSign, color: "text-yellow-500" },
                    { label: "Avg. Transaction", value: `₦${revenueAnalytics.summary.avgTransaction.toLocaleString()}`, icon: BarChart3, color: "text-purple-500" },
                  ].map(({ label, value, icon: Icon, color }) => (
                    <div key={label} className="bg-card border border-border/60 rounded-2xl p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <Icon className={`w-4 h-4 ${color}`} />
                        <p className="text-xs text-muted-foreground font-medium">{label}</p>
                      </div>
                      <p className="text-xl font-bold">{value}</p>
                    </div>
                  ))}
                </div>

                {/* Daily volume area chart */}
                <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1">
                  <h3 className="font-semibold text-sm mb-4">Daily Transaction Volume</h3>
                  <ResponsiveContainer width="100%" height={220}>
                    <AreaChart data={revenueAnalytics.daily} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                      <defs>
                        <linearGradient id="volGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="hsl(var(--primary))" stopOpacity={0.3} />
                          <stop offset="95%" stopColor="hsl(var(--primary))" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                      <XAxis dataKey="date" tick={{ fontSize: 10 }} tickFormatter={v => v.slice(5)} stroke="hsl(var(--muted-foreground))" />
                      <YAxis tick={{ fontSize: 10 }} tickFormatter={v => `₦${(v/1000).toFixed(0)}k`} stroke="hsl(var(--muted-foreground))" width={52} />
                      <Tooltip
                        formatter={(v: any) => [`₦${Number(v).toLocaleString()}`, "Volume"]}
                        labelFormatter={l => `Date: ${l}`}
                        contentStyle={{ background: "hsl(var(--card))", border: "1px solid hsl(var(--border))", borderRadius: "8px", fontSize: "12px" }}
                      />
                      <Area type="monotone" dataKey="volume" stroke="hsl(var(--primary))" strokeWidth={2} fill="url(#volGrad)" />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>

                {/* Service breakdown bar chart */}
                {revenueAnalytics.services.length > 0 && (
                  <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1">
                    <h3 className="font-semibold text-sm mb-4">Volume by Service</h3>
                    <ResponsiveContainer width="100%" height={200}>
                      <BarChart data={revenueAnalytics.services} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                        <XAxis dataKey="name" tick={{ fontSize: 10 }} stroke="hsl(var(--muted-foreground))" />
                        <YAxis tick={{ fontSize: 10 }} tickFormatter={v => `₦${(v/1000).toFixed(0)}k`} stroke="hsl(var(--muted-foreground))" width={52} />
                        <Tooltip
                          formatter={(v: any) => [`₦${Number(v).toLocaleString()}`, "Volume"]}
                          contentStyle={{ background: "hsl(var(--card))", border: "1px solid hsl(var(--border))", borderRadius: "8px", fontSize: "12px" }}
                        />
                        <Bar dataKey="volume" radius={[4, 4, 0, 0]}>
                          {revenueAnalytics.services.map((_, i) => (
                            <Cell key={i} fill={["#6366f1","#3b82f6","#10b981","#f59e0b","#ef4444","#8b5cf6","#ec4899","#14b8a6"][i % 8]} />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>

                    {/* Service breakdown table */}
                    <div className="mt-4 space-y-2">
                      {revenueAnalytics.services.map((svc, i) => {
                        const pct = revenueAnalytics.summary.totalVolume > 0
                          ? (svc.volume / revenueAnalytics.summary.totalVolume * 100).toFixed(1)
                          : "0";
                        return (
                          <div key={svc.name} className="flex items-center gap-3">
                            <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: ["#6366f1","#3b82f6","#10b981","#f59e0b","#ef4444","#8b5cf6","#ec4899","#14b8a6"][i % 8] }} />
                            <span className="text-xs font-medium capitalize flex-1">{svc.name}</span>
                            <span className="text-xs text-muted-foreground">{pct}%</span>
                            <span className="text-xs font-semibold">₦{svc.volume.toLocaleString()}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {revenueAnalytics.services.length === 0 && (
                  <div className="text-center py-10 text-muted-foreground">
                    <BarChart3 className="w-10 h-10 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">No completed transactions in the last 30 days yet.</p>
                  </div>
                )}
              </>
            ) : null}

            {/* ── Gateway Inflow Tracking ── */}
            <GatewayInflowPanel />

            {/* ── Provider Float Monitor ── */}
            {isSuperAdmin && <FloatMonitorPanel />}
          </div>
          </TabErrorBoundary>
        )}

        {/* ── Audit Trails Tab ── */}
        {tab === "security" && (
          <div className="space-y-6">
            <div>
              <h2 className="text-lg font-bold text-foreground">Security Monitoring</h2>
              <p className="text-sm text-muted-foreground">Security events, verification suite, and threat intelligence.</p>
            </div>

            {/* ── Access Invites (super-admin only) ── */}
            {isSuperAdmin && (
              <div className="bg-card border border-border/50 rounded-2xl p-5 shadow-e1 space-y-5">
                <div>
                  <h3 className="font-semibold flex items-center gap-2 select-none">
                    <Link2 className="w-4 h-4 text-primary" />
                    Access Invites
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5 select-none">Generate secure, time-limited links for private stakeholder testing. Each link locks to the first device that opens it.</p>
                </div>

                {/* Generator form */}
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-2.5 items-end">
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-muted-foreground select-none">Recipient Name</label>
                      <input
                        type="text"
                        placeholder="e.g. Tolu Adeyemi"
                        value={inviteName}
                        onChange={e => setInviteName(e.target.value)}
                        className="w-full h-9 rounded-xl border border-border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 transition-shadow"
                        data-testid="input-invite-name"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-muted-foreground select-none">Lifetime</label>
                      <select
                        value={inviteHours}
                        onChange={e => setInviteHours(e.target.value)}
                        className="h-9 rounded-xl border border-border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 transition-shadow cursor-pointer"
                        data-testid="select-invite-hours"
                      >
                        <option value="2">2 Hours</option>
                        <option value="4">4 Hours</option>
                        <option value="12">12 Hours</option>
                        <option value="24">24 Hours</option>
                      </select>
                    </div>
                    <Button
                      size="sm"
                      disabled={!inviteName.trim() || generateTempInviteMutation.isPending}
                      onClick={() => generateTempInviteMutation.mutate()}
                      className="h-9 gap-1.5 shrink-0"
                      data-testid="button-generate-invite"
                    >
                      {generateTempInviteMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
                      Generate Link
                    </Button>
                  </div>

                  {/* Generated URL output */}
                  {generatedUrl && (
                    <div className="flex items-center gap-2 p-3 rounded-xl bg-muted border border-border">
                      <input
                        readOnly
                        value={generatedUrl}
                        className="flex-1 min-w-0 bg-transparent text-xs font-mono text-foreground focus:outline-none select-all"
                        data-testid="input-generated-url"
                        onClick={e => (e.target as HTMLInputElement).select()}
                      />
                      <button
                        onClick={copyInviteUrl}
                        className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-semibold hover:bg-primary/90 active:scale-95 transition-all select-none"
                        data-testid="button-copy-invite-url"
                      >
                        {copiedInvite ? <><CheckCircle2 className="w-3 h-3" />Copied</> : <><Copy className="w-3 h-3" />Copy</>}
                      </button>
                    </div>
                  )}
                </div>

                {/* Existing invites list */}
                {(tempInvites ?? []).length > 0 && (
                  <div className="space-y-2">
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide select-none">Recent Invites</p>
                    <div className="space-y-1.5">
                      {(tempInvites ?? []).map((inv: any) => {
                        const expired = new Date() > new Date(inv.expiresAt);
                        return (
                          <div key={inv.id} className={`flex items-center gap-3 px-3 py-2.5 rounded-xl border text-xs ${expired ? "bg-muted/40 border-border/40 opacity-60" : inv.isUsed ? "bg-amber-50 dark:bg-amber-950/20 border-amber-200 dark:border-amber-800/40" : "bg-green-50 dark:bg-green-950/20 border-green-200 dark:border-green-800/40"}`} data-testid={`invite-row-${inv.id}`}>
                            <div className="flex-1 min-w-0">
                              <p className="font-semibold truncate">{inv.recipientName}</p>
                              <p className="text-muted-foreground mt-0.5">
                                {expired ? "Expired" : inv.isUsed ? "Claimed — device locked" : "Active"} · expires {format(new Date(inv.expiresAt), "MMM d, HH:mm")}
                              </p>
                            </div>
                            <span className={`shrink-0 text-micro font-bold uppercase tracking-wide px-2 py-0.5 rounded-full select-none ${expired ? "bg-muted text-muted-foreground" : inv.isUsed ? "bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400" : "bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400"}`}>
                              {expired ? "Expired" : inv.isUsed ? "Claimed" : "Active"}
                            </span>
                            <button
                              onClick={() => revokeTempInviteMutation.mutate(inv.id)}
                              disabled={revokeTempInviteMutation.isPending}
                              className="shrink-0 p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors select-none"
                              title="Revoke invite"
                              data-testid={`button-revoke-invite-${inv.id}`}
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Verification Suite */}
            <div className="bg-card border border-border/50 rounded-2xl p-5 space-y-4 shadow-e1">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h3 className="font-semibold flex items-center gap-2"><ShieldCheck className="w-4 h-4 text-green-500" />Verification Suite</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">Runs 7 live security checks against the database.</p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={runVerification}
                  disabled={verifyLoading}
                  data-testid="button-run-verification"
                  className="shrink-0 gap-2"
                >
                  {verifyLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Activity className="w-3.5 h-3.5" />}
                  {verifyLoading ? "Running…" : "Run Check"}
                </Button>
              </div>
              {verifyResult && (
                <div className="space-y-2">
                  <div className="flex items-center gap-3 text-sm">
                    <span className="flex items-center gap-1.5 text-green-600 font-semibold">
                      <CheckCircle2 className="w-4 h-4" />{verifyResult.passed} passed
                    </span>
                    {verifyResult.failed > 0 && (
                      <span className="flex items-center gap-1.5 text-red-500 font-semibold">
                        <AlertCircle className="w-4 h-4" />{verifyResult.failed} failed
                      </span>
                    )}
                    <span className="text-muted-foreground text-xs ml-auto">ran {format(new Date(verifyResult.runAt), "HH:mm:ss")}</span>
                  </div>
                  <div className="space-y-1.5">
                    {verifyResult.results?.map((r: any, i: number) => (
                      <div key={i} className={`flex items-start gap-3 px-3 py-2.5 rounded-xl border text-sm ${r.passed ? "bg-green-50 border-green-200 dark:bg-green-900/10 dark:border-green-800/40" : "bg-red-50 border-red-200 dark:bg-red-900/10 dark:border-red-800/40"}`} data-testid={`verify-check-${i}`}>
                        {r.passed
                          ? <CheckCircle2 className="w-4 h-4 text-green-500 shrink-0 mt-0.5" />
                          : <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />}
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-xs">{r.check}</p>
                          <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{r.details}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* 22-Point Audit Suite */}
            <div className="bg-card border border-border/50 rounded-2xl p-5 space-y-4 shadow-e1">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h3 className="font-semibold flex items-center gap-2"><ClipboardList className="w-4 h-4 text-blue-500" />Security Audit Suite</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">22-point audit across config, transactions, RBAC, sessions, and telemetry.</p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={runAuditSuite}
                  disabled={auditSuiteRunning}
                  data-testid="button-run-audit"
                  className="shrink-0 gap-2"
                >
                  {auditSuiteRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
                  {auditSuiteRunning ? "Running…" : "Run Audit"}
                </Button>
              </div>
              {auditSuiteResult && (
                <div className="space-y-3">
                  {/* Summary bar */}
                  <div className="flex items-center gap-3 flex-wrap text-xs font-semibold">
                    {auditSuiteResult.summary.critical > 0 && (
                      <span className="flex items-center gap-1 text-red-600 dark:text-red-400">
                        <AlertCircle className="w-3.5 h-3.5" />{auditSuiteResult.summary.critical} critical
                      </span>
                    )}
                    {auditSuiteResult.summary.high > 0 && (
                      <span className="flex items-center gap-1 text-orange-600 dark:text-orange-400">
                        <AlertCircle className="w-3.5 h-3.5" />{auditSuiteResult.summary.high} high
                      </span>
                    )}
                    {auditSuiteResult.summary.medium > 0 && (
                      <span className="flex items-center gap-1 text-yellow-600 dark:text-yellow-400">
                        <AlertCircle className="w-3.5 h-3.5" />{auditSuiteResult.summary.medium} medium
                      </span>
                    )}
                    {auditSuiteResult.summary.low > 0 && (
                      <span className="flex items-center gap-1 text-muted-foreground">
                        <AlertCircle className="w-3.5 h-3.5" />{auditSuiteResult.summary.low} low
                      </span>
                    )}
                    <span className="flex items-center gap-1 text-green-600 dark:text-green-400">
                      <CheckCircle2 className="w-3.5 h-3.5" />{auditSuiteResult.summary.passed} passed
                    </span>
                    <span className="text-muted-foreground font-normal ml-auto">
                      {auditSuiteResult.summary.passed}/{auditSuiteResult.summary.total} checks · {auditSuiteResult.environment} · {format(new Date(auditSuiteResult.runAt), "HH:mm:ss")}
                    </span>
                  </div>
                  {/* Findings grouped by severity */}
                  {(["critical","high","medium","low"] as const).map(sev => {
                    const sevFindings = auditSuiteResult.findings.filter((f: any) => !f.passed && f.severity === sev);
                    if (!sevFindings.length) return null;
                    const sevColors: Record<string, string> = {
                      critical: "bg-red-50 border-red-200 dark:bg-red-900/10 dark:border-red-800/40",
                      high: "bg-orange-50 border-orange-200 dark:bg-orange-900/10 dark:border-orange-800/40",
                      medium: "bg-yellow-50 border-yellow-200 dark:bg-yellow-900/10 dark:border-yellow-800/40",
                      low: "bg-muted/50 border-border",
                    };
                    const badgeColors: Record<string, string> = {
                      critical: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
                      high: "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
                      medium: "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400",
                      low: "bg-muted text-muted-foreground",
                    };
                    return (
                      <div key={sev} className="space-y-1.5">
                        {sevFindings.map((f: any, i: number) => (
                          <div key={i} className={`flex items-start gap-3 px-3 py-2.5 rounded-xl border text-sm ${sevColors[sev]}`} data-testid={`audit-finding-${sev}-${i}`}>
                            <span className={`text-micro font-bold uppercase tracking-wide px-1.5 py-0.5 rounded shrink-0 mt-0.5 ${badgeColors[sev]}`}>{sev}</span>
                            <div className="flex-1 min-w-0">
                              <p className="font-medium text-xs">{f.check}</p>
                              <p className="text-caption text-muted-foreground mt-0.5 leading-relaxed">{f.details}</p>
                            </div>
                            <span className="text-micro text-muted-foreground shrink-0 mt-0.5 uppercase">{f.category}</span>
                          </div>
                        ))}
                      </div>
                    );
                  })}
                  {/* Passed checks (collapsed list) */}
                  <details className="group">
                    <summary className="text-xs text-muted-foreground cursor-pointer hover:text-foreground select-none">
                      Show {auditSuiteResult.findings.filter((f: any) => f.passed).length} passed checks
                    </summary>
                    <div className="space-y-1.5 mt-2">
                      {auditSuiteResult.findings.filter((f: any) => f.passed).map((f: any, i: number) => (
                        <div key={i} className="flex items-start gap-3 px-3 py-2 rounded-xl border bg-green-50 border-green-200 dark:bg-green-900/10 dark:border-green-800/40 text-sm" data-testid={`audit-passed-${i}`}>
                          <CheckCircle2 className="w-3.5 h-3.5 text-green-500 shrink-0 mt-0.5" />
                          <div className="flex-1 min-w-0">
                            <p className="font-medium text-xs">{f.check}</p>
                            <p className="text-caption text-muted-foreground mt-0.5">{f.details}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              )}
            </div>

            {/* Security Events Log */}
            <div className="bg-card border border-border/50 rounded-2xl p-5 space-y-4 shadow-e1">
              <h3 className="font-semibold flex items-center gap-2"><Shield className="w-4 h-4 text-orange-500" />Security Event Log</h3>
              {securityEventsLoading ? (
                <div className="space-y-2">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-12 rounded-xl" />)}</div>
              ) : !(securityEventsData ?? []).length ? (
                <div className="text-center py-10 text-muted-foreground">
                  <Shield className="w-10 h-10 mx-auto mb-2 opacity-30" />
                  <p className="text-sm">No security events logged yet.</p>
                </div>
              ) : (
                <div className="space-y-1.5 max-h-[460px] overflow-y-auto pr-1">
                  {(securityEventsData ?? []).map((ev: any) => {
                    const severityColor =
                      ev.severity === "critical" ? "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400" :
                      ev.severity === "high" ? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400" :
                      ev.severity === "medium" ? "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400" :
                      "bg-muted text-muted-foreground";
                    return (
                      <div key={ev.id} className="bg-background border border-border/40 rounded-xl px-3 py-2.5 flex items-start gap-3" data-testid={`security-event-${ev.id}`}>
                        <span className={`text-micro font-bold uppercase tracking-wide px-1.5 py-0.5 rounded shrink-0 mt-0.5 ${severityColor}`}>{ev.severity}</span>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-mono font-semibold">{ev.type}</span>
                            {ev.endpoint && <span className="text-micro text-muted-foreground">{ev.endpoint}</span>}
                          </div>
                          <p className="text-micro text-muted-foreground mt-0.5 truncate">
                            {ev.ipAddress && <>{ev.ipAddress} · </>}
                            {ev.details ?? "No details"}
                          </p>
                        </div>
                        <p className="text-micro text-muted-foreground shrink-0 whitespace-nowrap">{format(new Date(ev.createdAt), "MMM d HH:mm")}</p>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "notifications" && (
          <div className="space-y-6 max-w-2xl">
            <div>
              <h2 className="text-lg font-bold text-foreground">Send Notification</h2>
              <p className="text-sm text-muted-foreground">Push a message to one user or everyone.</p>
            </div>

            {/* Target selector */}
            <div className="bg-card border border-border/50 rounded-2xl p-5 space-y-4 shadow-e1">
              <div>
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Recipient</p>
                <div className="flex gap-2">
                  <button
                    onClick={() => setNotifTarget("all")}
                    className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold border transition-all ${notifTarget === "all" ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:bg-muted"}`}
                    data-testid="notif-target-all"
                  >
                    <Users2 className="w-4 h-4" /> All Users
                  </button>
                  <button
                    onClick={() => setNotifTarget("user")}
                    className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold border transition-all ${notifTarget === "user" ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:bg-muted"}`}
                    data-testid="notif-target-user"
                  >
                    <UserCheck className="w-4 h-4" /> Specific User
                  </button>
                </div>
              </div>

              {notifTarget === "user" && (
                <div className="space-y-2">
                  <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Search User by Email / Name</label>
                  <Input
                    placeholder="Type to search users..."
                    value={notifUserSearch}
                    onChange={e => setNotifUserSearch(e.target.value)}
                    data-testid="input-notif-user-search"
                  />
                  {notifUserSearch.length >= 2 && (
                    <div className="border border-border rounded-xl overflow-hidden">
                      {(allUsers ?? [])
                        .filter(u =>
                          u.email?.toLowerCase().includes(notifUserSearch.toLowerCase()) ||
                          `${u.firstName} ${u.lastName}`.toLowerCase().includes(notifUserSearch.toLowerCase())
                        )
                        .slice(0, 6)
                        .map((u: any) => (
                          <button
                            key={u.id}
                            onClick={() => { setNotifUserId(u.id); setNotifUserSearch(`${u.firstName ?? ""} ${u.lastName ?? ""} (${u.email})`); }}
                            className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-muted transition-colors text-sm text-left border-b border-border/40 last:border-0"
                            data-testid={`notif-user-option-${u.id}`}
                          >
                            <div className="w-7 h-7 rounded-full bg-primary/15 flex items-center justify-center text-primary font-bold text-xs shrink-0">
                              {(u.firstName?.[0] || "?").toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <p className="font-medium truncate">{u.firstName} {u.lastName}</p>
                              <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                            </div>
                          </button>
                        ))
                      }
                    </div>
                  )}
                  {notifUserId && (
                    <p className="text-xs text-emerald-600 font-semibold flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> User selected</p>
                  )}
                </div>
              )}

              {/* Type */}
              <div>
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Type</p>
                <div className="flex flex-wrap gap-2">
                  {([
                    { v: "info",    label: "Info",    icon: Info,           cls: "text-blue-600 bg-blue-50 border-blue-200" },
                    { v: "success", label: "Success", icon: CheckCircle2,   cls: "text-green-600 bg-green-50 border-green-200" },
                    { v: "warning", label: "Warning", icon: AlertTriangle,  cls: "text-amber-600 bg-amber-50 border-amber-200" },
                    { v: "alert",   label: "Alert",   icon: AlertCircle,    cls: "text-red-600 bg-red-50 border-red-200" },
                  ] as const).map(({ v, label, icon: Icon, cls }) => (
                    <button
                      key={v}
                      onClick={() => setNotifType(v)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all ${notifType === v ? cls + " ring-2 ring-offset-1 ring-current" : "border-border text-muted-foreground hover:bg-muted"}`}
                      data-testid={`notif-type-${v}`}
                    >
                      <Icon className="w-3.5 h-3.5" /> {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Title */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Title</label>
                <Input
                  placeholder="e.g. System maintenance at midnight"
                  value={notifTitle}
                  maxLength={120}
                  onChange={e => setNotifTitle(e.target.value)}
                  data-testid="input-notif-title"
                />
              </div>

              {/* Body */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Message</label>
                <textarea
                  className="w-full min-h-[90px] px-3 py-2.5 text-sm rounded-xl border border-input bg-background resize-none focus:outline-none focus:ring-2 focus:ring-ring/40 transition-all"
                  placeholder="Full message body shown to users..."
                  value={notifBody}
                  maxLength={500}
                  onChange={e => setNotifBody(e.target.value)}
                  data-testid="input-notif-body"
                />
                <p className="text-micro text-muted-foreground text-right">{notifBody.length}/500</p>
              </div>

              <Button
                onClick={() => {
                  if (!notifTitle.trim() || !notifBody.trim()) { toast({ title: "Title and message are required.", variant: "destructive" }); return; }
                  if (notifTarget === "user" && !notifUserId) { toast({ title: "Select a user first.", variant: "destructive" }); return; }
                  sendNotifMutation.mutate({ target: notifTarget, userId: notifTarget === "user" ? notifUserId : undefined, title: notifTitle.trim(), body: notifBody.trim(), type: notifType });
                }}
                disabled={sendNotifMutation.isPending}
                className="w-full bg-primary hover:bg-primary/90 text-white font-semibold py-2.5"
                data-testid="button-send-notification"
              >
                {sendNotifMutation.isPending ? (
                  <><Loader2 className="w-4 h-4 animate-spin mr-2" /> Sending...</>
                ) : (
                  <><SendHorizonal className="w-4 h-4 mr-2" /> Send Notification</>
                )}
              </Button>
            </div>

            {/* ── Sent Notifications History (Admin Delete) ── */}
            <div className="bg-card border border-border/50 rounded-2xl overflow-hidden">
              <div className="flex items-center justify-between px-5 py-4 border-b border-border/50">
                <div>
                  <h3 className="font-bold text-base">Sent Notifications</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">Deleting removes it from all user inboxes instantly.</p>
                </div>
                <span className="text-xs bg-primary/10 text-primary px-2.5 py-1 rounded-full font-bold">{adminNotifList.length} sent</span>
              </div>

              {adminNotifList.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center">
                  <Bell className="w-8 h-8 text-muted-foreground/30 mb-2" />
                  <p className="text-sm font-medium text-muted-foreground">No notifications sent yet</p>
                </div>
              ) : (
                <div className="divide-y divide-border/40 max-h-[480px] overflow-y-auto">
                  {adminNotifList.map((n: any) => (
                    <div key={n.id} className="flex items-start gap-3 px-5 py-3.5 hover:bg-muted/30 transition-colors group">
                      <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 text-xs font-bold mt-0.5 ${
                        n.type === "success" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400" :
                        n.type === "warning" ? "bg-amber-100 text-amber-700" :
                        n.type === "alert"   ? "bg-red-100 text-red-600" :
                                               "bg-blue-100 text-blue-700"
                      }`}>
                        {n.type === "success" ? "✓" : n.type === "warning" ? "!" : n.type === "alert" ? "✕" : "i"}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-sm font-semibold text-foreground">{n.title}</p>
                          <span className={`text-micro font-bold px-2 py-0.5 rounded-full shrink-0 mt-0.5 ${n.target === "all" ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}>
                            {n.target === "all" ? "All users" : "Specific"}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed line-clamp-2">{n.body}</p>
                        <p className="text-micro text-muted-foreground/50 mt-1">
                          {n.target !== "all" && (n.recipientEmail || n.userId) && <span className="mr-2">→ {n.recipientEmail || n.userId}</span>}
                          {n.createdAt && new Date(n.createdAt).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}
                        </p>
                      </div>
                      <button
                        onClick={() => setConfirmAction({ kind: "deleteNotification", id: n.id, title: n.title, userId: n.target === "user" ? n.userId : undefined })}
                        disabled={deleteAdminNotifMutation.isPending}
                        className="shrink-0 p-1.5 rounded-lg opacity-0 group-hover:opacity-100 hover:bg-destructive/10 hover:text-destructive text-muted-foreground transition-all mt-0.5"
                        title="Delete from all inboxes"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── Disputes Tab ── */}
        {tab === "disputes" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-foreground">Dispute Management</h2>
                <p className="text-sm text-muted-foreground">All filed transaction disputes. Click a row to review and resolve.</p>
              </div>
              <span className="text-xs bg-muted text-muted-foreground px-2.5 py-1 rounded-full font-semibold">{txDisputesList.length} total</span>
            </div>

            {/* Status filter tabs */}
            <div className="flex gap-2 flex-wrap">
              {["ALL", "PENDING", "INVESTIGATING", "RESOLUTION_PENDING", "RESOLVED"].map(s => {
                const count = s === "ALL" ? txDisputesList.length : txDisputesList.filter((d: any) => d.status === s).length;
                return (
                  <button key={s} onClick={() => {}} className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all ${
                    s === "PENDING" ? "border-amber-300 bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:border-amber-700 dark:text-amber-400"
                    : s === "INVESTIGATING" ? "border-blue-300 bg-blue-50 text-blue-700 dark:bg-blue-900/20 dark:border-blue-700 dark:text-blue-400"
                    : s === "RESOLVED" ? "border-green-300 bg-green-50 text-green-700 dark:bg-green-900/20 dark:border-green-700 dark:text-green-400"
                    : "border-border text-muted-foreground bg-muted/40"
                  }`}>
                    {s} <span className="ml-1 opacity-70">({count})</span>
                  </button>
                );
              })}
            </div>

            {txDisputesList.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-16 text-center">
                <div className="w-14 h-14 rounded-2xl bg-muted flex items-center justify-center mb-3">
                  <AlertTriangle className="w-6 h-6 text-muted-foreground/40" />
                </div>
                <p className="font-semibold text-foreground">No disputes filed yet</p>
                <p className="text-sm text-muted-foreground mt-1">When users report problems, they appear here.</p>
              </div>
            ) : (
              <div className="bg-card border border-border/50 rounded-2xl overflow-hidden shadow-e1">
                {/* Table header */}
                <div className="hidden md:grid grid-cols-6 px-4 py-2.5 bg-muted/50 border-b border-border/40 text-micro font-bold text-muted-foreground uppercase tracking-wider gap-3">
                  <span className="col-span-2">Reference / User</span>
                  <span>Issue</span>
                  <span>Amount</span>
                  <span>Status</span>
                  <span>Filed</span>
                </div>

                {txDisputesList.map((d: any) => (
                  <button
                    key={d.id}
                    onClick={() => { setSelectedDispute(d); setDisputeAdminNotes(d.adminNotes || ""); setDisputeNewStatus(d.status); }}
                    className="w-full grid grid-cols-2 md:grid-cols-6 gap-3 px-4 py-3.5 border-b border-border/30 hover:bg-muted/30 transition-colors text-left last:border-0"
                    data-testid={`dispute-row-${d.id}`}
                  >
                    <div className="col-span-2 md:col-span-2">
                      <p className="text-xs font-mono font-bold text-foreground truncate">{d.transactionRef}</p>
                      <p className="text-caption text-muted-foreground mt-0.5">{d.userFirstName} {d.userLastName} · {d.userEmail}</p>
                    </div>
                    <div className="hidden md:block">
                      <p className="text-xs font-semibold text-foreground">{d.issueType?.replace(/_/g, " ")}</p>
                    </div>
                    <div className="hidden md:block">
                      <p className="text-xs font-bold text-foreground">₦{parseFloat(d.amount || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
                    </div>
                    <div>
                      <span className={`inline-flex text-micro font-bold px-2 py-0.5 rounded-full ${
                        d.status === "PENDING" ? "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"
                        : d.status === "INVESTIGATING" ? "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400"
                        : d.status === "RESOLUTION_PENDING" ? "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400"
                        : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                      }`}>{d.status}</span>
                    </div>
                    <div className="hidden md:block">
                      <p className="text-caption text-muted-foreground">{d.createdAt ? new Date(d.createdAt).toLocaleDateString("en-NG", { day: "2-digit", month: "short", year: "numeric" }) : "-"}</p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ── Landing Page Emails (read-only notice board) ─────────────────── */}
        {tab === "guest-chat" && (
          <GuestChatPanel />
        )}

        {/* ── Admin Audit Log ─────────────────────────────────────────────── */}
        {tab === "audit-log" && (
          <AuditLogPanel apiBase={API_BASE} />
        )}


        {/* ── Dispute Detail Sidebar ── */}
        {selectedDispute && (
          <div className="fixed inset-0 z-50 flex items-stretch justify-end bg-black/50 backdrop-blur-sm" onClick={() => setSelectedDispute(null)}>
            <div
              className="w-full max-w-xl bg-card h-full overflow-y-auto shadow-2xl border-l border-border/50"
              onClick={e => e.stopPropagation()}
            >
              {/* Sidebar Header */}
              <div className="flex items-center justify-between px-5 py-4 border-b border-border/40 sticky top-0 bg-card/95 backdrop-blur-sm z-10">
                <div>
                  <h3 className="font-bold text-base">Dispute Detail</h3>
                  <p className="text-xs text-muted-foreground font-mono">{selectedDispute.transactionRef}</p>
                </div>
                <button onClick={() => setSelectedDispute(null)} className="p-1.5 rounded-lg hover:bg-muted transition-colors">
                  <X className="w-4 h-4 text-muted-foreground" />
                </button>
              </div>

              <div className="p-5 space-y-5">
                {/* Mini Receipt */}
                <div className="bg-muted/40 rounded-2xl border border-border/40 overflow-hidden">
                  <div className="bg-gradient-to-r from-primary to-primary/70 px-4 py-2.5 flex items-center justify-between">
                    <p className="text-xs font-bold text-white uppercase tracking-wide">Transaction Receipt</p>
                    <span className="text-micro text-white/80 font-semibold bg-white/20 px-2 py-0.5 rounded-full">{selectedDispute.transactionType?.toUpperCase()}</span>
                  </div>
                  <div className="px-4 py-3 space-y-2">
                    {[
                      ["Amount", `₦${parseFloat(selectedDispute.amount || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`],
                      ["User", `${selectedDispute.userFirstName || ""} ${selectedDispute.userLastName || ""} (${selectedDispute.userEmail})`],
                      ["Recipient", selectedDispute.recipientName || "—"],
                      ["Bank", selectedDispute.recipientBank || "—"],
                      ["Filed", selectedDispute.createdAt ? new Date(selectedDispute.createdAt).toLocaleString("en-NG") : "—"],
                    ].map(([label, value]) => (
                      <div key={label} className="flex items-start justify-between gap-4">
                        <span className="text-caption text-muted-foreground shrink-0">{label}</span>
                        <span className="text-caption font-semibold text-foreground text-right break-words max-w-[60%]">{value}</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* User Report */}
                <div className="space-y-2">
                  <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">User Report</p>
                  <div className="bg-muted/30 rounded-xl p-3.5 space-y-2">
                    <div className="flex items-center gap-2">
                      <span className={`text-micro font-bold px-2 py-0.5 rounded-full ${
                        selectedDispute.issueType === "FAILED_TRANSFER" ? "bg-red-100 text-red-700"
                        : selectedDispute.issueType === "DOUBLE_DEBIT" ? "bg-orange-100 text-orange-700"
                        : "bg-muted text-muted-foreground"
                      }`}>{selectedDispute.issueType?.replace(/_/g, " ")}</span>
                    </div>
                    <p className="text-sm text-foreground leading-relaxed">{selectedDispute.userComment || <em className="text-muted-foreground">No comment provided</em>}</p>
                  </div>
                </div>

                {/* Admin Investigation Notes */}
                <div className="space-y-2">
                  <label className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Admin Investigation Notes</label>
                  <textarea
                    value={disputeAdminNotes}
                    onChange={e => setDisputeAdminNotes(e.target.value)}
                    placeholder="Internal notes visible only to admins…"
                    rows={4}
                    className="w-full px-3 py-2.5 text-sm rounded-xl border border-input bg-background resize-none focus:outline-none focus:ring-2 focus:ring-ring/40 text-foreground"
                  />
                </div>

                {/* Status Update */}
                <div className="space-y-2">
                  <label className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Update Status</label>
                  <div className="relative">
                    <select
                      value={disputeNewStatus}
                      onChange={e => setDisputeNewStatus(e.target.value)}
                      className="w-full h-11 pl-3 pr-8 rounded-xl border border-input bg-background text-sm appearance-none focus:outline-none focus:ring-2 focus:ring-ring/40 text-foreground"
                    >
                      <option value="PENDING">PENDING</option>
                      <option value="INVESTIGATING">INVESTIGATING</option>
                      <option value="RESOLUTION_PENDING">RESOLUTION PENDING</option>
                      <option value="RESOLVED">RESOLVED</option>
                    </select>
                    <ChevronDown className="absolute right-3 top-3 w-4 h-4 text-muted-foreground pointer-events-none" />
                  </div>
                  {(disputeNewStatus === "INVESTIGATING" || disputeNewStatus === "RESOLVED") && (
                    <p className="text-caption text-blue-600 dark:text-blue-400 font-medium flex items-center gap-1">
                      <Bell className="w-3 h-3" /> User will be notified via in-app notification and email.
                    </p>
                  )}
                </div>

                {/* Save */}
                <button
                  onClick={() => updateTxDisputeMutation.mutate({ id: selectedDispute.id, status: disputeNewStatus, adminNotes: disputeAdminNotes })}
                  disabled={updateTxDisputeMutation.isPending}
                  className="w-full h-12 rounded-2xl bg-primary text-primary-foreground font-bold text-sm flex items-center justify-center gap-2 hover:opacity-90 transition-opacity disabled:opacity-50"
                >
                  {updateTxDisputeMutation.isPending ? <><Loader2 className="w-4 h-4 animate-spin" /> Saving…</> : "Save & Notify User"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── Pricing Tiers & Referrals Tab ── */}
        {tab === "pricing" && isSuperAdmin && (
          <div className="space-y-6">
            <div>
              <h2 className="text-lg font-bold text-foreground">Pricing & Referrals</h2>
              <p className="text-sm text-muted-foreground">Manage dynamic transfer fee tiers and the referral reward program.</p>
            </div>

            {/* Referral stats summary */}
            {referralData && (
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="bg-card border border-border/60 rounded-2xl p-4">
                  <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Total Referrals</p>
                  <p className="text-2xl font-bold">{(referralData.referrals ?? []).length}</p>
                </div>
                <div className="bg-card border border-border/60 rounded-2xl p-4">
                  <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Completed</p>
                  <p className="text-2xl font-bold text-emerald-600">{(referralData.referrals ?? []).filter((r: any) => r.status === "completed").length}</p>
                </div>
                <div className="bg-card border border-border/60 rounded-2xl p-4">
                  <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Tokens Awarded</p>
                  <p className="text-2xl font-bold">{referralData.tokensAwarded ?? 0}</p>
                </div>
                <div className="bg-card border border-border/60 rounded-2xl p-4">
                  <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Budget Cap</p>
                  <p className="text-2xl font-bold">{referralData.budgetCap ?? 10000}</p>
                  <div className="w-full bg-muted rounded-full h-1.5 mt-2">
                    <div className="bg-primary h-1.5 rounded-full transition-all" style={{ width: `${Math.min(100, ((referralData.tokensAwarded ?? 0) / (referralData.budgetCap || 1)) * 100)}%` }} />
                  </div>
                </div>
              </div>
            )}

            {/* Pricing Tiers */}
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
              <div className="p-5 border-b border-border/60 flex items-center justify-between">
                <div>
                  <h3 className="font-bold">Transfer Fee Tiers</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">Amount ranges → flat fees. Token fee waives the markup (break-even for PulsePay).</p>
                </div>
                <button
                  onClick={() => { setShowTierForm(true); setEditingTier(null); setTierForm({ label: "", minAmount: "", maxAmount: "", standardFee: "", tokenFee: "", sortOrder: "0", isActive: true }); }}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90"
                >
                  <PlusCircle className="w-3.5 h-3.5" /> Add Tier
                </button>
              </div>

              {/* Add/Edit form */}
              {(showTierForm || editingTier) && (
                <div className="p-5 border-b border-border/60 bg-muted/30">
                  <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide mb-3">{editingTier ? "Edit Tier" : "New Tier"}</p>
                  <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
                    <div>
                      <label className="text-micro font-bold text-muted-foreground uppercase">Label</label>
                      <input value={tierForm.label} onChange={e => setTierForm(f => ({ ...f, label: e.target.value }))} placeholder="e.g. Standard" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                    </div>
                    <div>
                      <label className="text-micro font-bold text-muted-foreground uppercase">Min Amount (₦)</label>
                      <input type="number" value={tierForm.minAmount} onChange={e => setTierForm(f => ({ ...f, minAmount: e.target.value }))} placeholder="0" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                    </div>
                    <div>
                      <label className="text-micro font-bold text-muted-foreground uppercase">Max Amount (₦, blank = unlimited)</label>
                      <input type="number" value={tierForm.maxAmount} onChange={e => setTierForm(f => ({ ...f, maxAmount: e.target.value }))} placeholder="Unlimited" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                    </div>
                    <div>
                      <label className="text-micro font-bold text-muted-foreground uppercase">Standard Fee (₦)</label>
                      <input type="number" value={tierForm.standardFee} onChange={e => setTierForm(f => ({ ...f, standardFee: e.target.value }))} placeholder="50" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                    </div>
                    <div>
                      <label className="text-micro font-bold text-muted-foreground uppercase">Token Fee (₦)</label>
                      <input type="number" value={tierForm.tokenFee} onChange={e => setTierForm(f => ({ ...f, tokenFee: e.target.value }))} placeholder="25" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                    </div>
                    <div>
                      <label className="text-micro font-bold text-muted-foreground uppercase">Sort Order</label>
                      <input type="number" value={tierForm.sortOrder} onChange={e => setTierForm(f => ({ ...f, sortOrder: e.target.value }))} className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                    </div>
                  </div>
                  <div className="flex items-center gap-2 mt-3">
                    <label className="flex items-center gap-2 text-xs cursor-pointer">
                      <input type="checkbox" checked={tierForm.isActive} onChange={e => setTierForm(f => ({ ...f, isActive: e.target.checked }))} className="rounded" />
                      Active
                    </label>
                  </div>
                  <div className="flex gap-2 mt-3">
                    <button onClick={() => { setShowTierForm(false); setEditingTier(null); }} className="px-4 py-2 rounded-xl border border-border text-xs font-semibold hover:bg-muted">Cancel</button>
                    <button
                      disabled={createTierMutation.isPending || updateTierMutation.isPending}
                      onClick={() => {
                        const payload = { label: tierForm.label, minAmount: parseFloat(tierForm.minAmount), maxAmount: tierForm.maxAmount ? parseFloat(tierForm.maxAmount) : null, standardFee: parseFloat(tierForm.standardFee), tokenFee: parseFloat(tierForm.tokenFee), sortOrder: parseInt(tierForm.sortOrder), isActive: tierForm.isActive };
                        if (editingTier) updateTierMutation.mutate({ id: editingTier.id, data: payload });
                        else createTierMutation.mutate(payload);
                      }}
                      className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                    >
                      {editingTier ? "Save Changes" : "Create Tier"}
                    </button>
                  </div>
                </div>
              )}

              {/* Tiers table */}
              {pricingTiers.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground"><DollarSign className="w-8 h-8 mx-auto mb-2 opacity-30" /><p className="text-sm">No pricing tiers configured.</p></div>
              ) : (
                <div className="divide-y divide-border/40">
                  {pricingTiers.map((tier: any) => (
                    <div key={tier.id} className="flex items-center gap-3 p-4 hover:bg-muted/20 transition-colors">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-sm">{tier.label}</span>
                          {!tier.isActive && <span className="text-micro bg-muted text-muted-foreground px-1.5 py-0.5 rounded-full font-bold">Inactive</span>}
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          ₦{parseFloat(tier.minAmount).toLocaleString()} – {tier.maxAmount ? `₦${parseFloat(tier.maxAmount).toLocaleString()}` : "unlimited"}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-xs font-semibold">Standard: <span className="text-foreground">₦{parseFloat(tier.standardFee).toLocaleString()}</span></p>
                        <p className="text-xs text-emerald-600 font-medium">Token: ₦{parseFloat(tier.tokenFee).toLocaleString()}</p>
                      </div>
                      <div className="flex gap-1 shrink-0">
                        <button onClick={() => { setEditingTier(tier); setShowTierForm(false); setTierForm({ label: tier.label, minAmount: String(tier.minAmount), maxAmount: tier.maxAmount ? String(tier.maxAmount) : "", standardFee: String(tier.standardFee), tokenFee: String(tier.tokenFee), sortOrder: String(tier.sortOrder ?? 0), isActive: tier.isActive }); }} className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"><Eye className="w-3.5 h-3.5" /></button>
                        <button onClick={() => setConfirmAction({ kind: "deleteTier", id: tier.id, label: tier.label })} className="p-1.5 rounded-lg hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"><Trash2 className="w-3.5 h-3.5" /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Token Adjustment */}
            <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1">
              <h3 className="font-bold mb-1">Manual Token Adjustment</h3>
              <p className="text-xs text-muted-foreground mb-4">Add or remove free-transfer tokens from a user. Use positive delta to add, negative to remove.</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-micro font-bold text-muted-foreground uppercase">User ID</label>
                  <input value={tokenAdjustUserId} onChange={e => setTokenAdjustUserId(e.target.value)} placeholder="User ID" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                </div>
                <div>
                  <label className="text-micro font-bold text-muted-foreground uppercase">Delta (e.g. +3 or -1)</label>
                  <input type="number" value={tokenAdjustDelta} onChange={e => setTokenAdjustDelta(e.target.value)} placeholder="3" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                </div>
                <div>
                  <label className="text-micro font-bold text-muted-foreground uppercase">Reason</label>
                  <input value={tokenAdjustReason} onChange={e => setTokenAdjustReason(e.target.value)} placeholder="e.g. Compensation" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                </div>
              </div>
              <button
                className="mt-3 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                disabled={!tokenAdjustUserId || !tokenAdjustDelta || adjustTokensMutation.isPending}
                onClick={() => adjustTokensMutation.mutate({ userId: tokenAdjustUserId, delta: parseInt(tokenAdjustDelta), reason: tokenAdjustReason })}
              >
                {adjustTokensMutation.isPending ? "Applying…" : "Apply Adjustment"}
              </button>
            </div>

            {/* Recent Referrals Table */}
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
              <div className="p-5 border-b border-border/60">
                <h3 className="font-bold">Recent Referrals</h3>
                <p className="text-xs text-muted-foreground">Latest referral relationships and their milestone status.</p>
              </div>
              {!(referralData?.referrals?.length) ? (
                <div className="p-8 text-center text-muted-foreground"><Users2 className="w-8 h-8 mx-auto mb-2 opacity-30" /><p className="text-sm">No referrals yet.</p></div>
              ) : (
                <div className="divide-y divide-border/40 max-h-96 overflow-y-auto">
                  {(referralData?.referrals ?? []).map((r: any) => (
                    <div key={r.id} className="flex items-center gap-3 px-5 py-3 hover:bg-muted/20 transition-colors">
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-semibold truncate">{r.referrer_first} {r.referrer_last} <span className="text-muted-foreground font-normal">→</span> {r.referee_first} {r.referee_last}</p>
                        <p className="text-micro text-muted-foreground">{r.referrer_email} · Code: {r.referral_code}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <span className={`text-micro font-bold px-2 py-0.5 rounded-full ${r.status === "completed" ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400" : "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"}`}>{r.status}</span>
                        {r.tokens_awarded > 0 && <p className="text-micro text-muted-foreground mt-0.5">+{r.tokens_awarded} tokens</p>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── Compliance Tab ── */}
        {tab === "compliance" && isSuperAdmin && (
          <TabErrorBoundary label="Compliance">
            <ComplianceTab isSuperAdmin={isSuperAdmin} />
          </TabErrorBoundary>
        )}

        {/* ── Transaction Monitoring Tab ── */}
        {tab === "tx-monitor" && isSuperAdmin && (
          <TabErrorBoundary label="Transaction Monitoring">
            <TxMonitorTab />
          </TabErrorBoundary>
        )}

        {/* ── Document Vault Tab ── */}
        {tab === "doc-vault" && isSuperAdmin && (
          <TabErrorBoundary label="Document Vault">
            <DocVaultTab isSuperAdmin={isSuperAdmin} />
          </TabErrorBoundary>
        )}

        {/* ── STR Report Tab ── */}
        {tab === "str-report" && isSuperAdmin && (
          <TabErrorBoundary label="STR Reports">
            <StrReportTab />
          </TabErrorBoundary>
        )}

        {/* ── KYC Review Tab ── */}
        {tab === "kyc" && (
          <TabErrorBoundary label="KYC Review">
            <KycReviewPanel
              pendingKyc={pendingKyc}
              onRefresh={() => queryClient.invalidateQueries({ queryKey: ["/api/admin/kyc/pending"] })}
              isSuperAdmin={isSuperAdmin}
            />
          </TabErrorBoundary>
        )}

        {tab === "audit" && (
          <div className="space-y-4">
            <div>
              <h2 className="text-xl font-bold">Audit Log</h2>
              <p className="text-sm text-muted-foreground">Complete record of all admin actions.</p>
            </div>
            {auditLoading ? (
              <div className="space-y-2">{[...Array(10)].map((_, i) => <Skeleton key={i} className="h-14 rounded-xl" />)}</div>
            ) : (auditTrails ?? []).length === 0 ? (
              <div className="text-center py-12 text-muted-foreground"><ClipboardList className="w-10 h-10 mx-auto mb-2 opacity-30" /><p className="text-sm">No audit records yet.</p></div>
            ) : (
              <div className="space-y-1.5">
                {(auditTrails ?? []).map((trail: any) => {
                  let parsedDetails: Record<string, any> | null = null;
                  try { parsedDetails = trail.details ? JSON.parse(trail.details) : null; } catch {}
                  // Show "Name (email)" when both are resolved; fall back to "System Administrator"
                  const actorDisplay = trail.actorName
                    ? `${trail.actorName}${trail.actorEmail ? ` (${trail.actorEmail})` : ""}`
                    : "System Administrator";
                  // Fields already scrubbed server-side; keep client-side guard in sync
                  const STRIP_KEYS = ["userId", "adminId", "targetId", "reviewedBy", "updatedBy"];
                  return (
                    <div key={trail.id} className="bg-card border border-border/50 rounded-xl px-4 py-3 flex items-start gap-3 select-none" data-testid={`audit-row-${trail.id}`}>
                      <div className="w-2 h-2 rounded-full bg-primary mt-1.5 shrink-0" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-bold font-mono bg-muted px-2 py-0.5 rounded">{trail.action}</span>
                          {trail.targetType && (
                            <span className="text-xs text-muted-foreground capitalize">{trail.targetType.replace(/_/g, " ")}</span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          by <span className="font-medium text-foreground">{actorDisplay}</span>
                          {trail.ipAddress && <> · {trail.ipAddress}</>}
                        </p>
                        {parsedDetails && Object.keys(parsedDetails).length > 0 && (
                          <p className="text-micro text-muted-foreground mt-0.5 truncate">
                            {Object.entries(parsedDetails)
                              .filter(([k]) => !STRIP_KEYS.includes(k))
                              .map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`)
                              .join(" · ")}
                          </p>
                        )}
                      </div>
                      <p className="text-micro text-muted-foreground shrink-0 whitespace-nowrap">{format(new Date(trail.createdAt), "MMM d HH:mm")}</p>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
        </div>
      </main>

      {/* Admin Role Confirmation Modal */}
      {showAdminConfirm && selectedUserForAdmin && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-card border border-border rounded-2xl p-6 max-w-sm w-full space-y-4">
            <div>
              <h3 className="font-bold text-lg">Confirm Admin Access Change</h3>
              <p className="text-sm text-muted-foreground mt-1">Are you sure you want to <span className="font-semibold">{adminAction === "grant" ? "grant" : "revoke"}</span> admin access?</p>
            </div>
            <div className="bg-muted/40 border border-border/50 rounded-xl p-4">
              <p className="text-xs text-muted-foreground mb-2">User:</p>
              <p className="font-semibold">{selectedUserForAdmin.firstName} {selectedUserForAdmin.lastName}</p>
              <p className="text-xs text-muted-foreground mt-1">{selectedUserForAdmin.email}</p>
            </div>
            {adminAction === "grant" && (
              <p className="text-xs text-orange-600 bg-orange-100 p-3 rounded-lg">
                <span className="font-semibold">⚠ Warning:</span> This user will gain access to all admin functions.
              </p>
            )}
            <div className="flex gap-3 pt-2">
              <button onClick={() => setShowAdminConfirm(false)} className="flex-1 px-4 py-2.5 rounded-lg border border-border hover:bg-muted transition-colors text-sm font-semibold" data-testid="button-confirm-cancel">Cancel</button>
              <button onClick={() => { roleMutation.mutate({ userId: selectedUserForAdmin.id, makeAdmin: adminAction === "grant" }); setShowAdminConfirm(false); }} disabled={roleMutation.isPending} className={`flex-1 px-4 py-2.5 rounded-lg text-white font-semibold transition-colors ${adminAction === "grant" ? "bg-primary hover:bg-primary/90 disabled:opacity-50" : "bg-red-500 hover:bg-red-600 disabled:opacity-50"}`} data-testid="button-confirm-action">{roleMutation.isPending ? "Processing..." : adminAction === "grant" ? "Grant Admin" : "Revoke Admin"}</button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation for consequential admin actions. Replaces the native
          window.confirm() dialogs, which could not emphasise the amount and
          defaulted focus onto the confirming button. */}
      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(o) => !o && setConfirmAction(null)}
        tone="destructive"
        pending={
          requeryTransferMut.isPending ||
          refundDecisionMut.isPending ||
          deleteAdminNotifMutation.isPending ||
          deleteTierMutation.isPending
        }
        title={
          confirmAction?.kind === "flagRefund" ? "Flag this transfer for refund?"
          : confirmAction?.kind === "approveRefund" ? "Approve this refund?"
          : confirmAction?.kind === "rejectRefund" ? "Reject this refund request?"
          : confirmAction?.kind === "deleteNotification" ? "Delete this notification?"
          : confirmAction?.kind === "deleteTier" ? "Delete this pricing tier?"
          : ""
        }
        description={
          confirmAction?.kind === "flagRefund"
            ? "This does not move any money. It sends the transfer to Refund approvals for a finance admin to review. Only flag it if you are confident the money did not leave."
          : confirmAction?.kind === "approveRefund"
            ? "This credits the customer's wallet immediately and cannot be undone. Confirm first that the payout did not reach the recipient."
          : confirmAction?.kind === "rejectRefund"
            ? "No money will be moved. The customer's refund request will be closed as rejected."
          : confirmAction?.kind === "deleteNotification"
            ? `"${confirmAction.title}" will be removed from every inbox it was delivered to.`
          : confirmAction?.kind === "deleteTier"
            ? `The "${confirmAction.label}" tier will no longer be used to price transfers. Existing transactions are unaffected.`
          : ""
        }
        amount={confirmAction?.kind === "approveRefund" ? confirmAction.amount : undefined}
        amountLabel="Amount to be credited"
        confirmLabel={
          confirmAction?.kind === "flagRefund" ? "Flag for refund"
          : confirmAction?.kind === "approveRefund" ? "Approve refund"
          : confirmAction?.kind === "rejectRefund" ? "Reject request"
          : "Delete"
        }
        onConfirm={() => {
          if (!confirmAction) return;
          switch (confirmAction.kind) {
            case "flagRefund":
              requeryTransferMut.mutate({ id: confirmAction.id, forceReverse: true });
              break;
            case "approveRefund":
              refundDecisionMut.mutate({ id: confirmAction.id, decision: "approve" });
              break;
            case "rejectRefund":
              refundDecisionMut.mutate({ id: confirmAction.id, decision: "reject" });
              break;
            case "deleteNotification":
              deleteAdminNotifMutation.mutate({ notifId: confirmAction.id, userId: confirmAction.userId });
              break;
            case "deleteTier":
              deleteTierMutation.mutate(confirmAction.id);
              break;
          }
          setConfirmAction(null);
        }}
      />
    </div>
    </div>
  );
}


