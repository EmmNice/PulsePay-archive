import { useQuery, useMutation } from "@tanstack/react-query";
import { startRegistration } from "@simplewebauthn/browser";
import { queryClient } from "@/lib/queryClient";
import React, { useState, useEffect, useRef, Component } from "react";
import type { ReactNode } from "react";
import { Link } from "wouter";
import { formatDate } from "@/lib/formatDate";
import { SupportCenter } from "@/components/admin/SupportCenter";
import { CustomerProfile } from "@/components/admin/CustomerProfile";
import { SupportAiCentre } from "@/components/admin/SupportAiCentre";
import { SecurityEventLog, type SecurityEventSummary } from "@/components/admin/SecurityEventLog";
import { ProfileChangeQueue } from "@/components/admin/ProfileChangeQueue";
import { BillReconciliationQueue } from "@/components/admin/BillReconciliationQueue";
import { CardWithdrawalReviewQueue } from "@/components/admin/CardWithdrawalReviewQueue";
import { InboundFundingReconciliation } from "@/components/admin/InboundFundingReconciliation";
import { CardReconciliationPanel } from "@/components/admin/CardReconciliationPanel";
import { CardSupportPanel } from "@/components/admin/CardSupportPanel";
import { LimitUpgradeQueue } from "@/components/admin/LimitUpgradeQueue";
import { AdminStaffRoll } from "@/components/admin/AdminStaffRoll";
import { MyStaffProfile } from "@/components/admin/MyStaffProfile";
import { FraudQueue } from "@/components/admin/FraudQueue";
import { RiskPanel } from "@/components/admin/RiskPanel";
import { BrandsPanel } from "@/components/admin/BrandsPanel";
import { BillerPricingPanel } from "@/components/admin/BillerPricingPanel";
import KillSwitchPanel from "@/components/admin/KillSwitchPanel";
import { EmailBroadcastPanel } from "@/components/admin/EmailBroadcastPanel";
import { EmailCompose } from "@/components/admin/email/EmailCompose";
import { EmailCampaigns } from "@/components/admin/email/EmailCampaigns";
import { EmailAudiences } from "@/components/admin/email/EmailAudiences";
import { EmailSubscribers } from "@/components/admin/email/EmailSubscribers";
import { EmailInboundLog } from "@/components/admin/email/EmailInboundLog";
import { BillCatalogue } from "@/components/admin/billCatalogue/BillCatalogue";
import TransactionTrace from "@/components/admin/TransactionTrace";
import {
  Activity,
  AlertCircle,
  AlertOctagon,
  AlertTriangle,
  ArrowDownLeft,
  ArrowLeftRight,
  Ban,
  BarChart3,
  Bell,
  Bot,
  CalendarDays,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  ClipboardList,
  Clock,
  Copy,
  CornerUpLeft,
  CreditCard,
  Crown,
  Database,
  DollarSign,
  Eye,
  FileDown,
  FileText,
  Fingerprint,
  Gift,
  HeadphonesIcon,
  Image as ImageIcon,
  Inbox,
  Info,
  KeyRound,
  Layers,
  LayoutDashboard,
  Link2,
  Loader2,
  Lock,
  LogOut,
  Mail,
  Megaphone,
  MessageCircle,
  MinusCircle,
  Percent,
  Phone,
  PlusCircle,
  Receipt,
  RefreshCw,
  RotateCcw,
  Scale as ScaleIcon,
  Search,
  Send,
  SendHorizonal,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  ToggleLeft,
  ToggleRight,
  Trash2,
  TrendingDown,
  TrendingUp,
  Tv,
  Undo2,
  UserCheck,
  UserCog,
  UserX,
  User,
  Users,
  Users2,
  Wallet,
  Wifi,
  X,
  XSquare,
  Zap,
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
import { Input } from "@/components/ui/input";
import { CurrencyInput } from "@/components/CurrencyInput";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConfirmDialog } from "@/components/ds/ConfirmDialog";

import { copyText } from "@/lib/clipboard";
import { CBN_REACTIVATION_DAILY_LIMIT_LABEL, CBN_REACTIVATION_HOURS } from "@workspace/nigeria";
type AdminTab = "overview" | "profile" | "users" | "customer-360" | "customer-controls" | "transactions" | "support" | "support-ai" | "admin-members" | "controls" | "cards-support" | "cards-ops" | "cards-settings" | "banners" | "notifications" | "email-broadcast" | "email-compose" | "email-campaigns" | "email-audiences" | "email-subscribers" | "email-inbound" | "audit" | "revenue" | "security" | "kyc" | "limit-upgrades" | "audit-log" | "pricing" | "referrals" | "compliance" | "fraud" | "risk" | "approvals" | "tx-monitor" | "doc-vault" | "str-report" | "psb-integration" | "brands" | "biller-pricing" | "profile-changes" | "bill-reconciliation" | "bill-catalogue";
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
          <button onClick={() => this.setState({ error: null })} className="mt-2 px-4 py-2 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold hover:opacity-90 transition-opacity">Retry</button>
        </div>
      );
    }
    return this.props.children;
  }
}
type SupportSubTab = "public" | "live-chat";
type ChatTicketFilter = "all" | "open" | "pending" | "resolved" | "reopened";

/**
 * Naira for the admin summary cards.
 *
 * ## Why this exists
 *
 * The revenue cards were formatted `₦${(value / 1000).toFixed(2)}k` unconditionally. Real
 * gross fees of ₦61.32 therefore rendered as **₦0.06k** — a number that looks like a
 * placeholder, on the one screen whose entire job is to state what the platform earned.
 * Reported as "make sure the revenue is actually real, not mock"; the figure was real, the
 * formatting made it unbelievable.
 *
 * So the unit follows the magnitude: exact kobo below a thousand, because early revenue is
 * genuinely small and rounding it to nothing is worse than a long string; `k` and `m` above
 * that, where the digits stop carrying information.
 */
function adminMoney(value: number): string {
  if (!Number.isFinite(value)) return "₦0.00";
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `₦${(value / 1_000_000).toFixed(2)}m`;
  if (abs >= 10_000) return `₦${(value / 1_000).toFixed(1)}k`;
  // Grouped and to the kobo. ₦61.32 reads as ₦61.32.
  return `₦${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Exact naira for the customer record desk — never abbreviated.
 *
 * `adminMoney` collapses magnitude to `k`/`m` because summary cards trade precision for
 * scannability. The opposite is true where an operator is about to move a specific
 * customer's money: a wallet shown as "₦1.2m" beside a debit field is how you approve the
 * wrong figure. Every balance, adjustment and ledger amount on the control desk therefore
 * renders in full, grouped, always to the kobo — `₦4,036.00`, not `₦4,036` and not `₦4.0k`.
 * Accepts the string amounts the API returns (wallet.balance, tx.amount) or a number.
 */
function nairaExact(value: string | number | null | undefined): string {
  const n = typeof value === "number" ? value : parseFloat(String(value ?? ""));
  if (!Number.isFinite(n)) return "₦0.00";
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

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
/**
 * Change your own staff password.
 *
 * Requires the current password as a step-up, and posts to /api/staff/auth/change-password — the
 * standalone staff identity, not the customer auth stack. This is how a staff member replaces a
 * bootstrap/invite password with their own, in the console, without env vars.
 */
function StaffPasswordCard() {
  const { toast } = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next.length < 8) { toast({ title: "New password must be at least 8 characters", variant: "destructive" }); return; }
    if (next !== confirm) { toast({ title: "Passwords do not match", variant: "destructive" }); return; }
    setBusy(true);
    try {
      const r = await apiRequest("POST", "/api/staff/auth/change-password", { currentPassword: current, newPassword: next });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.message || "Could not change password");
      toast({ title: "Password changed", description: "Use your new password next time you sign in." });
      setCurrent(""); setNext(""); setConfirm("");
    } catch (err: any) {
      toast({ title: "Could not change password", description: err.message, variant: "destructive" });
    } finally { setBusy(false); }
  };

  return (
    <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-3" data-testid="staff-password-card">
      <div>
        <h3 className="text-sm font-bold flex items-center gap-2"><Lock className="w-4 h-4" /> Change your password</h3>
        <p className="text-xs text-muted-foreground mt-1">
          Set your own staff password. Requires your current password.
        </p>
      </div>
      <form onSubmit={submit} className="space-y-2 max-w-sm">
        <input
          type="password" required value={current} onChange={(e) => setCurrent(e.target.value)}
          placeholder="Current password" autoComplete="current-password"
          className="w-full px-3 py-2 rounded-lg border border-border bg-background text-sm"
          data-testid="staff-pw-current"
        />
        <input
          type="password" required value={next} onChange={(e) => setNext(e.target.value)}
          placeholder="New password (min. 8 characters)" autoComplete="new-password"
          className="w-full px-3 py-2 rounded-lg border border-border bg-background text-sm"
          data-testid="staff-pw-new"
        />
        <input
          type="password" required value={confirm} onChange={(e) => setConfirm(e.target.value)}
          placeholder="Confirm new password" autoComplete="new-password"
          className="w-full px-3 py-2 rounded-lg border border-border bg-background text-sm"
          data-testid="staff-pw-confirm"
        />
        <button
          type="submit" disabled={busy || !current || !next || !confirm}
          className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary-fill text-primary-foreground text-sm font-semibold disabled:opacity-50"
          data-testid="staff-pw-submit"
        >
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Lock className="w-4 h-4" />}
          {busy ? "Changing…" : "Change password"}
        </button>
      </form>
    </div>
  );
}

function AdminProfilePanel({ user }: { user: any }) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [firstName, setFirstName] = useState(user?.firstName || "");
  const [lastName, setLastName] = useState(user?.lastName || "");
  const [phone, setPhone] = useState(user?.phone || "");
  const [saving, setSaving] = useState(false);

  const roleLabel = user?.isSuperAdmin ? "Super Admin" : user?.isFinanceAdmin ? "Finance Admin" : user?.isComplianceAdmin ? "Compliance Admin" : user?.isSupportAdmin ? "Support Admin" : user?.isCardAdmin ? "Card Admin" : "Admin";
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
        <div className="w-10 h-10 rounded-full bg-primary-fill flex items-center justify-center text-primary-foreground font-bold text-sm shrink-0">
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
              className={`px-2.5 py-1 rounded-lg text-micro font-semibold border transition-colors ${days === d ? "bg-primary-fill text-primary-foreground border-primary" : "bg-background border-border hover:bg-muted"}`}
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
                        <p className="text-micro text-muted-foreground">{t.createdAt ? formatDate(t.createdAt, "MMM d, HH:mm") : ""} · User {t.userId}</p>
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
  // Off by default. A positive value turns the low-balance watch on; 0 keeps it quiet — see the
  // note by the input and the server-side control for why the USD wallet float alarm is opt-in.
  const [threshold, setThreshold] = React.useState("0");
  const [saving, setSaving] = React.useState(false);

  const handleSaveThreshold = async () => {
    setSaving(true);
    try {
      const r = await apiRequest("PATCH", "/api/admin/float-threshold", { threshold: parseFloat(threshold) });
      if (!r.ok) { const e = await r.json(); throw new Error(e.message); }
      toast({
        title: "Saved",
        description: parseFloat(threshold) > 0
          ? `You'll be alerted when the USD wallet float drops below $${threshold}.`
          : "USD wallet float alert is off.",
      });
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally { setSaving(false); }
  };

  const isLow = data && parseFloat(threshold) > 0 && data.totalUSD < parseFloat(threshold);

  return (
    <div className={`bg-card border rounded-2xl overflow-hidden ${isLow ? "border-red-300 dark:border-red-700" : "border-border/60"}`} data-testid="float-monitor-panel">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
        <Wallet className="w-4 h-4 text-blue-500" />
        <h3 className="font-bold text-sm">Customer Funds &amp; 30-Day Flow</h3>
        {isLow && (
          <span className="text-micro px-2 py-0.5 bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 rounded-full font-bold animate-pulse ml-1">
            ⚠ USD FLOAT LOW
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
              <p className="text-sm font-bold text-red-700 dark:text-red-400">🚨 USD wallet float below your alert threshold</p>
              <p className="text-xs text-red-600 dark:text-red-500 mt-0.5">
                Current: ${data.totalUSD.toFixed(2)} · Threshold: ${threshold} · Shortfall: ${(parseFloat(threshold) - data.totalUSD).toFixed(2)}
              </p>
            </div>
          )}

          {/*
            What this panel is, and what it is NOT — because the "USD float" number here read as an
            alarm when it is normally $0 by design. Virtual card balances (naira and USD alike) are
            held at the issuer (Swerv), not in these wallet totals, and are shown in the Cards
            section. These figures are customer WALLET holdings and the last 30 days of wallet flow.
          */}
          <div className="bg-blue-50/60 dark:bg-blue-900/10 border border-blue-200/60 dark:border-blue-800/60 rounded-xl p-3">
            <p className="text-xs text-blue-700 dark:text-blue-400">
              These are customer <span className="font-semibold">wallet</span> balances and 30-day wallet flow.
              Virtual card balances — both naira and USD — are held on the cards at the issuer (Swerv) and
              appear in the <span className="font-semibold">Cards</span> section, not here. A $0 USD wallet
              total is normal, because customers hold their dollars on their cards.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            {[
              { label: "Customer NGN wallet balances", value: `₦${(data.totalNGN / 1000).toFixed(2)}k`, color: "text-foreground", bg: "bg-muted/40" },
              { label: "Customer USD wallet balances", value: `$${data.totalUSD.toFixed(2)}`, color: isLow ? "text-red-600" : "text-blue-600", bg: isLow ? "bg-red-50 dark:bg-red-900/10" : "bg-blue-50 dark:bg-blue-900/10" },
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
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">USD Wallet Float Alert (optional)</p>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground font-semibold">$</span>
                <input
                  type="number"
                  value={threshold}
                  onChange={e => setThreshold(e.target.value)}
                  className="w-full pl-7 pr-3 py-2 text-sm bg-background border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary"
                  placeholder="0"
                  data-testid="input-float-threshold"
                />
              </div>
              <Button size="sm" onClick={handleSaveThreshold} disabled={saving} className="rounded-lg text-xs px-4" data-testid="btn-save-float-threshold">
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
            <p className="text-micro text-muted-foreground">Leave at 0 to keep this off (recommended — USD is held on cards, not in wallets). Set a positive amount only if you keep a USD wallet float you want watched; you'll then be alerted when it drops below it.</p>
          </div>
          <p className="text-micro text-muted-foreground text-right">
            {data.walletCount} wallets · as of {data.timestamp ? formatDate(data.timestamp, "HH:mm:ss") : "—"}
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
                    {r.periodStart ? formatDate(r.periodStart, "d MMM yyyy") : r.runDate ? formatDate(r.runDate, "d MMM yyyy") : "—"}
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
                  {ctrl.updatedAt && <p className="text-micro text-muted-foreground">Updated {formatDate(ctrl.updatedAt, "MMM d, yyyy HH:mm")}</p>}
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

  /*
   * The destinations a banner may open, fetched rather than compiled in.
   *
   * The server serves the same array it validates writes against, so this dropdown cannot offer an
   * option that saving would reject, and a destination retired on the server disappears from the
   * picker on the next load instead of failing at save time. That is the whole reason it is an
   * endpoint and not a constant in this bundle.
   */
  const { data: destinationsPayload, isLoading: destinationsLoading } = useQuery<{
    destinations: Array<{ id: string; label: string; group: string; requiresKyc?: boolean; entersCardSection?: boolean }>;
  }>({
    queryKey: ["/api/admin/banner-destinations"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/banner-destinations`, { credentials: "include" });
      if (!r.ok) throw new Error("Could not load banner destinations");
      return r.json();
    },
    // Reference data — it only changes when the app ships a new screen.
    staleTime: 10 * 60 * 1000,
  });
  const bannerDestinations = destinationsPayload?.destinations;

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
            <span className="inline-block mt-3 px-4 py-2 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold">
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
          {/*
            Where the banner appears.

            Two independent surfaces: the dashboard carousel, and the Support Centre's
            notice area — which is what replaced a hardcoded "scheduled maintenance"
            card in the app. Posting a support notice no longer needs a release.

            Activating one only deactivates its OWN placement, so a security notice on
            Support does not silently take a marketing promo off the home screen.
          */}
          <div>
            <label className="text-xs font-medium text-muted-foreground mb-1 block">Where it appears</label>
            <select
              value={newBanner.placement}
              onChange={e => setNewBanner((b: any) => ({ ...b, placement: e.target.value }))}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              data-testid="select-banner-placement"
            >
              <option value="home">Home screen carousel</option>
              <option value="support">Support Centre notice</option>
            </select>
          </div>
          {/*
            ── WHERE THE BANNER GOES ──────────────────────────────────────────────
            
            This was a single free-text "Link URL" box, and the app did exactly one thing with
            whatever went in it: `Linking.openURL(ctaUrl)`. So there was no way to send a customer
            to Airtime, Cards or Vault — and an operator who typed `/airtime`, the obvious thing to
            try, published a banner whose button silently did nothing.
            
            Now the type is chosen first and the second field follows from it. Internal destinations
            come from a CLOSED list served by the server (`/api/admin/banner-destinations`), which is
            the same array that validates the write — so an option cannot be offered here that saving
            would reject, and a retired destination disappears from the picker rather than failing at
            save time. There is deliberately no way to type an internal route by hand.
          */}
          <div>
            <label className="text-xs font-medium text-muted-foreground mb-1 block">When tapped</label>
            <select
              value={newBanner.ctaType}
              onChange={e => setNewBanner((b: any) => ({ ...b, ctaType: e.target.value }))}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              data-testid="select-banner-cta-type"
            >
              <option value="screen">Open a PulsePay screen</option>
              <option value="url">Open an external web page</option>
              <option value="none">Nothing — announcement only</option>
            </select>
          </div>

          {newBanner.ctaType === "screen" ? (
            <div>
              <label className="text-xs font-medium text-muted-foreground mb-1 block">Destination</label>
              <select
                value={newBanner.ctaDestination}
                onChange={e => setNewBanner((b: any) => ({ ...b, ctaDestination: e.target.value }))}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                data-testid="select-banner-destination"
                disabled={destinationsLoading}
              >
                <option value="">{destinationsLoading ? "Loading…" : "Choose a screen…"}</option>
                {/*
                  Grouped, because a flat list of thirty-odd entries is not navigable. The groups come
                  from the server's own catalogue so they cannot drift from it either.
                */}
                {Object.entries(
                  (bannerDestinations ?? []).reduce((acc: Record<string, any[]>, d: any) => {
                    (acc[d.group] ||= []).push(d);
                    return acc;
                  }, {}),
                ).map(([group, items]) => (
                  <optgroup key={group} label={group}>
                    {(items as any[]).map((d) => (
                      <option key={d.id} value={d.id}>{d.label}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              {/*
                Preview + the guard warning. An operator choosing "Create a new card" should know the
                customer will meet the card PIN and a KYC check on arrival — not because the banner
                enforces either (it does not, and must not), but because a campaign that lands on a
                gate is a campaign with a worse conversion rate than expected.
              */}
              {(() => {
                const chosen = (bannerDestinations ?? []).find((d: any) => d.id === newBanner.ctaDestination);
                if (!chosen) return null;
                const guards = [
                  chosen.requiresKyc ? "asks for identity verification" : null,
                  chosen.entersCardSection ? "asks for the card PIN or biometric" : null,
                ].filter(Boolean);
                return (
                  <p className="text-micro text-muted-foreground mt-1" data-testid="text-banner-destination-preview">
                    Opens <span className="font-semibold text-foreground">{chosen.label}</span>
                    {guards.length > 0 ? ` — this screen ${guards.join(" and ")} before it opens.` : "."}
                  </p>
                );
              })()}
            </div>
          ) : newBanner.ctaType === "url" ? (
            <div>
              <label className="text-xs font-medium text-muted-foreground mb-1 block">External web address</label>
              <Input value={newBanner.ctaUrl} onChange={e => setNewBanner((b: any) => ({ ...b, ctaUrl: e.target.value }))} placeholder="https://..." data-testid="input-banner-cta-url" />
              <p className="text-micro text-muted-foreground mt-1">Must start with https://. Opens outside the app.</p>
            </div>
          ) : (
            <div className="flex items-end">
              <p className="text-micro text-muted-foreground">This banner will not be tappable.</p>
            </div>
          )}
        </div>

        <Button
          onClick={() => {
            if (!newBanner.imageUrl) { toast({ title: "Upload an image first.", variant: "destructive" }); return; }
            createBannerMutation.mutate({
              imageUrl: newBanner.imageUrl,
              ctaText: newBanner.ctaText,
              placement: newBanner.placement,
              ctaType: newBanner.ctaType,
              // Only the field the chosen type actually uses. Sending both would let a stale value
              // from a type the operator switched away from reach the server.
              ...(newBanner.ctaType === "screen" ? { ctaDestination: newBanner.ctaDestination } : {}),
              ...(newBanner.ctaType === "url" ? { ctaUrl: newBanner.ctaUrl } : {}),
            });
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

  /*
   * The bank's tier, re-read live on request.
   *
   * The queue already carries a stored mirror of it, so the reviewer sees the comparison without
   * waiting on the provider. This is for when they want to confirm it right now — typically just
   * before approving.
   */
  const [tierInfo, setTierInfo] = React.useState<any | null>(null);
  const [checkingTier, setCheckingTier] = React.useState(false);

  const recheckProviderTier = async (userId: string) => {
    setCheckingTier(true);
    try {
      const r = await apiRequest("POST", `/api/admin/users/${userId}/provider-tier/refresh`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.message || "Could not read the tier");
      setTierInfo(d);
      onRefresh();
    } catch (e: any) {
      toast({ title: "Could not re-check", description: e.message, variant: "destructive" });
    } finally { setCheckingTier(false); }
  };

  const handleSelect = (u: any) => {
    setSelected(u);
    setRejectReason("");
    setDocUrl(null);
    setTierInfo(null);
    setOrderBlocked(null);
    if (u.kycDocPath) loadDoc(u.id);
  };

  /** Set when the server refuses an approval because the bank has not reached tier 2. */
  const [orderBlocked, setOrderBlocked] = React.useState<any | null>(null);

  const handleReview = async (action: "APPROVE" | "REJECT", overrideOrder = false) => {
    if (!selected) return;
    if (action === "REJECT" && !rejectReason.trim()) {
      toast({ title: "Rejection reason required", variant: "destructive" });
      return;
    }
    if (overrideOrder && !rejectReason.trim()) {
      toast({
        title: "A reason is required to override",
        description:
          "Say why tier 3 is correct while the bank has not confirmed tier 2. It is recorded against you.",
        variant: "destructive",
      });
      return;
    }
    setReviewing(true);
    try {
      const r = await apiRequest("POST", "/api/admin/kyc/review", {
        userId: selected.id,
        action,
        /*
         * The reason field doubles as the override reason. An override without one is refused
         * server-side, and a forced out-of-order grant is the decision an audit asks about later.
         */
        reason: action === "REJECT" || overrideOrder ? rejectReason.trim() : undefined,
        ...(overrideOrder ? { overrideTierOrder: true } : {}),
      });
      const d = await r.json();
      if (!r.ok) {
        /*
         * The ordering refusal is not a failure the reviewer caused, and it is not permanent — it
         * clears once the bank completes tier 2. So it is surfaced as its own state with the
         * override offered from there, rather than as a generic error toast.
         */
        if (d?.code === "TIER_ORDER_NOT_MET") {
          setOrderBlocked(d);
          toast({
            title: "Tier 2 is not complete at the bank",
            description: d.message,
            variant: "destructive",
          });
          return;
        }
        throw new Error(d.message);
      }
      /*
       * On approval, say what did NOT change as well as what did. "Upgraded to Tier 3" alone reads
       * as though the account is a tier 3 account everywhere — but this raises OUR limits only,
       * and the bank's caps are what apply to money in the account.
       */
      const bank = d?.providerTier;
      toast({
        title: action === "APPROVE" ? "✅ Tier 3 approved here" : "❌ KYC Rejected",
        description: action === "APPROVE"
          ? `${selected.firstName || selected.email} is now Tier 3 on PulsePay. ${
              bank?.tier != null
                ? `The bank still has this wallet on Tier ${bank.tier}, so their limits have not changed.`
                : "The bank's tier for this wallet could not be read."
            }`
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
                      Submitted {u.updatedAt ? formatDate(u.updatedAt, "d MMM yyyy, h:mm a") : "—"}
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
                      { label: "Submitted", value: selected.updatedAt ? formatDate(selected.updatedAt, "d MMM yyyy") : "—" },
                    ].map(({ label, value }) => (
                      <div key={label} className="bg-muted/40 rounded-lg p-2">
                        <p className="text-micro text-muted-foreground uppercase tracking-wide">{label}</p>
                        <p className="font-semibold mt-0.5 truncate">{value}</p>
                      </div>
                    ))}
                  </div>

                  {/*
                    ── What the bank has this wallet on ──────────────────────────────
                    Approving here raises OUR limits. It does not move the bank's, and the bank's
                    caps are what apply to money in the account — so a reviewer needs to see the
                    two tiers side by side before deciding, not infer that they agree.

                    `detail` and the state both come from the server so this screen and the
                    compliance record cannot describe the same gap differently.
                  */}
                  {(() => {
                    const t = tierInfo ?? selected.providerTier;
                    if (!t) return null;
                    const state = t.state;
                    const bad = state === "ahead" || state === "unreadable";
                    const providerTier = tierInfo ? tierInfo.providerTier : t.tier;
                    return (
                      <div
                        className={`rounded-xl p-3 border text-xs ${
                          bad
                            ? "bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800"
                            : "bg-muted/40 border-border/50"
                        }`}
                        data-testid={`kyc-provider-tier-${selected.id}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <p className="font-bold uppercase tracking-wide text-micro text-muted-foreground">
                            Tier at the bank
                          </p>
                          <button
                            type="button"
                            disabled={checkingTier}
                            onClick={() => void recheckProviderTier(selected.id)}
                            className="text-micro font-semibold text-primary inline-flex items-center gap-1 hover:underline disabled:opacity-50"
                            data-testid={`btn-recheck-tier-${selected.id}`}
                          >
                            <RefreshCw className={`w-3 h-3 ${checkingTier ? "animate-spin" : ""}`} />
                            Re-check
                          </button>
                        </div>
                        <p className="mt-1 font-semibold">
                          Bank: {providerTier != null ? `Tier ${providerTier}` : "not read"} · Here: Tier{" "}
                          {selected.kycTier}
                        </p>
                        <p className="mt-1 text-muted-foreground">{t.detail}</p>
                        {/*
                          Stated BEFORE the reviewer presses Approve. Being refused after the round
                          trip is how an operator learns to reach straight for the override.
                        */}
                        {t.tier3Allowed === false && (
                          <p className="mt-1 font-semibold" data-testid={`tier3-blocked-${selected.id}`}>
                            Tier 3 cannot be granted yet — {t.tier3Blocker}
                          </p>
                        )}
                        {/*
                          Whether a real upgrade request was ever submitted. Null is the state every
                          tier-3 customer was in: nobody had asked the bank, and nothing on the
                          customer's record could reveal it.
                        */}
                        {!tierInfo && (
                          <p className="mt-1 text-muted-foreground">
                            {t.requestedTier
                              ? `Upgrade to tier ${t.requestedTier} requested${
                                  t.requestedAt ? ` on ${formatDate(t.requestedAt, "d MMM yyyy")}` : ""
                                }.`
                              : "No upgrade has ever been requested from the bank for this wallet."}
                          </p>
                        )}
                      </div>
                    );
                  })()}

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
                              {/* Documents are now stored as `kyc-docs/<userId>/<uuid>.pdf`.
                                  Show the filename only — the prefix is storage
                                  bookkeeping and pushes the useful part off-screen. */}
                              <p className="text-sm font-medium break-all">{selected.kycDocPath.split("/").pop()}</p>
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

                  {/*
                    ── Approve refused because tier 2 is not complete at the bank ──────────
                    The application stays PENDING_REVIEW and nothing was written: the customer has
                    done nothing wrong and their document is still valid, so this is a wait rather
                    than a rejection. The override lives here, directly under the reason it exists,
                    and it reuses the note field below — which the server requires.
                  */}
                  {orderBlocked && (
                    <div
                      className="rounded-xl p-3 border bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 space-y-2"
                      data-testid="kyc-order-blocked"
                    >
                      <p className="text-xs font-bold text-foreground">Not approved — tiers are sequential</p>
                      <p className="text-xs text-muted-foreground">{orderBlocked.message}</p>
                      <p className="text-micro text-muted-foreground">
                        Nothing was written. This application stays in the queue and can be approved
                        once the bank completes Tier 2.
                      </p>
                      <Button
                        variant="destructive"
                        className="w-full rounded-xl h-9 font-semibold gap-2 text-xs"
                        onClick={() => handleReview("APPROVE", true)}
                        disabled={reviewing}
                        data-testid="btn-kyc-override-order"
                      >
                        <AlertTriangle className="w-3.5 h-3.5" />
                        Approve anyway — needs a reason, recorded against you
                      </Button>
                    </div>
                  )}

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
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary-fill text-primary-foreground text-xs font-semibold hover:opacity-90 transition-opacity">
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
              className={`px-2 py-1 rounded-lg text-micro font-semibold border transition-all ${category === c ? "bg-primary-fill text-primary-foreground border-primary" : "border-border text-muted-foreground hover:bg-accent"}`}>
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
              {filtered.map((log: any) => {
                /*
                 * The endpoint returns snake_case keys with `timestamp` (not `createdAt`) and
                 * `log_id`/`target_user_id`. Reading camelCase here is what showed "Invalid Date"
                 * and blank Admin/Role on every row while Action (no underscore) rendered fine.
                 */
                const when = log.timestamp ? new Date(log.timestamp) : null;
                const admin = log.admin_email?.split("@")[0] || log.admin_id || "—";
                const role = String(log.admin_role || "").replace(/_/g, " ") || "—";
                return (
                  <tr key={log.log_id ?? `${log.timestamp}-${log.action}`} className="hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">
                      {when && !Number.isNaN(when.getTime())
                        ? when.toLocaleString("en-NG", { dateStyle: "short", timeStyle: "short" })
                        : "—"}
                    </td>
                    <td className="px-4 py-3 font-medium text-foreground truncate max-w-[120px]">{admin}</td>
                    <td className="px-4 py-3">
                      <span className="px-2 py-0.5 rounded-full bg-primary/10 text-primary font-semibold text-micro capitalize">{role}</span>
                    </td>
                    <td className="px-4 py-3 font-semibold text-foreground">{String(log.action ?? "").replace(/_/g, " ")}</td>
                    <td className="px-4 py-3"><span className={`px-2 py-0.5 rounded-full text-micro font-semibold ${categoryColors[log.category] || "bg-muted text-muted-foreground"}`}>{log.category}</span></td>
                    <td className="px-4 py-3 text-muted-foreground truncate max-w-[100px]">{log.target_user_id || "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}


/**
 * The two things 9PSB are waiting on from us, made clickable.
 *
 * Both exist because the answer could not be produced any other way:
 *
 * - **Gender probe.** 9PSB asked for "the payload and response body" for the gender
 *   rejection, and there is no response body — our own code refuses first, so the
 *   request is never sent and neither side has the artefact. This sends one
 *   deliberately. If 9PSB accept it, the field is not mandatory and we can stop
 *   stranding customers whose BVN record has no gender.
 * - **Webhook credential.** The password has to be created somewhere. Typing one by
 *   hand produces something guessable, and pasting it through a chat or an AI session
 *   puts it in a transcript that outlives the secret. Generated server-side with
 *   crypto.randomBytes, shown once, stored nowhere.
 */
function PsbIntegrationPanel() {
  const [probeInput, setProbeInput] = React.useState({
    bvn: "",
    dateOfBirth: "",
    phoneNo: "",
    lastName: "",
    otherNames: "",
    email: "",
    /** "" omits the field entirely; otherwise the literal value to send. */
    gender: "",
    /** Send `gender` as a JSON number rather than a string. */
    genderAsNumber: true,
  });
  const [probeResult, setProbeResult] = React.useState<any>(null);
  const [probeBusy, setProbeBusy] = React.useState(false);
  const [probeError, setProbeError] = React.useState<string | null>(null);

  const [credential, setCredential] = React.useState<any>(null);
  const [credBusy, setCredBusy] = React.useState(false);
  const [copied, setCopied] = React.useState<string | null>(null);

  const { user: adminUser } = useAuth();
  const [payloadUserId, setPayloadUserId] = React.useState("");
  const [payloadResult, setPayloadResult] = React.useState<any>(null);
  const [payloadBusy, setPayloadBusy] = React.useState(false);
  const [payloadError, setPayloadError] = React.useState<string | null>(null);

  const loadPayload = async () => {
    setPayloadBusy(true);
    setPayloadError(null);
    setPayloadResult(null);
    // Blank means "my own account", which is also the only case shown unmasked.
    const target = payloadUserId.trim() || adminUser?.id || "";
    if (!target) {
      setPayloadError("Could not determine your user id — enter one explicitly.");
      setPayloadBusy(false);
      return;
    }
    try {
      const res = await apiRequest(
        "GET",
        `/api/admin/diag/psb/open-wallet-payload/${encodeURIComponent(target)}`,
      );
      const d = await res.json();
      if (!res.ok) setPayloadError(d?.message || `Request failed (${res.status})`);
      else setPayloadResult(d);
    } catch (e: any) {
      setPayloadError(e?.message ?? "Request failed");
    }
    setPayloadBusy(false);
  };

  const copy = async (label: string, value: string) => {
    try {
      await copyText(value);
      setCopied(label);
      setTimeout(() => setCopied((c) => (c === label ? null : c)), 2000);
    } catch {
      /* clipboard blocked — the value is on screen to select manually */
    }
  };

  const runProbe = async () => {
    setProbeBusy(true);
    setProbeError(null);
    setProbeResult(null);
    try {
      /*
        * `gender` is converted to a real JSON number when asked for, because that is the
        * distinction being tested: `{"gender":0}` and `{"gender":"0"}` are different
        * requests, and sending the string when we meant the number would answer the
        * wrong question. An empty selection omits the key altogether.
        */
      const { genderAsNumber, gender, ...rest } = probeInput;
      const payload: Record<string, unknown> = { ...rest };
      if (gender !== "") payload.gender = genderAsNumber ? Number(gender) : gender;

      const res = await apiRequest("POST", "/api/admin/diag/psb/open-wallet-gender-probe", payload);
      const d = await res.json();
      if (!res.ok) {
        setProbeError(d?.message || d?.error || `Request failed (${res.status})`);
        setProbeResult(d?.providerResponse ? d : null);
      } else {
        setProbeResult(d);
      }
    } catch (e: any) {
      setProbeError(e?.message ?? "Request failed");
    }
    setProbeBusy(false);
  };

  const generateCredential = async () => {
    setCredBusy(true);
    try {
      const res = await apiRequest("POST", "/api/admin/diag/psb/webhook-credential", {});
      setCredential(await res.json());
    } catch (e: any) {
      setCredential({ error: e?.message ?? "Failed to generate" });
    }
    setCredBusy(false);
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-bold text-foreground">9PSB Integration</h2>
        <p className="text-sm text-muted-foreground">
          The two outstanding items 9PSB asked us for. Both are diagnostic — neither moves
          customer money.
        </p>
      </div>

      {/* ── 1. Webhook credential ─────────────────────────────────────────── */}
      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4">
        <div>
          <h3 className="text-base font-bold text-foreground">Webhook credential (their item 6)</h3>
          <p className="text-xs text-muted-foreground mt-1">
            Generates a fresh Basic auth password and shows the exact URL to send them. The
            password is created here, shown once, and stored nowhere — copy it before you
            close this.
          </p>
        </div>

        <button
          onClick={generateCredential}
          disabled={credBusy}
          className="px-4 py-2 rounded-xl bg-primary-fill text-primary-foreground text-sm font-semibold disabled:opacity-50"
        >
          {credBusy ? "Generating…" : credential ? "Generate a new one" : "Generate credential"}
        </button>

        {credential?.error && (
          <p className="text-sm text-destructive">{credential.error}</p>
        )}

        {credential && !credential.error && (
          <div className="space-y-3">
            <div className="rounded-xl bg-amber-50 border border-amber-200 p-3">
              <p className="text-xs font-semibold text-amber-900">
                Copy the password now. It is not saved anywhere and cannot be shown again.
              </p>
            </div>

            {[
              { label: "Webhook URL", value: credential.webhookUrl },
              { label: "Username", value: credential.username },
              { label: "Password", value: credential.password, secret: true },
            ].map((row) => (
              <div key={row.label} className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground w-28 shrink-0">{row.label}</span>
                <code
                  className={`flex-1 text-xs bg-muted rounded-lg px-3 py-2 break-all ${
                    row.secret ? "font-bold text-foreground" : "text-foreground"
                  }`}
                >
                  {row.value}
                </code>
                <button
                  onClick={() => copy(row.label, row.value)}
                  className="px-2 py-1.5 rounded-lg border border-border text-micro font-semibold text-muted-foreground hover:bg-accent shrink-0"
                >
                  {copied === row.label ? "Copied" : "Copy"}
                </button>
              </div>
            ))}

            <div className="text-xs text-muted-foreground space-y-1.5 pt-1">
              <p className="font-semibold text-foreground">
                Currently live on this deployment:{" "}
                {credential.currentlyConfigured?.username && credential.currentlyConfigured?.password ? (
                  <span className="text-emerald-600">configured</span>
                ) : (
                  <span className="text-amber-600">not configured — all webhooks rejected</span>
                )}
              </p>
              <ol className="list-decimal ml-4 space-y-1">
                {(credential.nextSteps ?? []).map((s: string, i: number) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            </div>
          </div>
        )}
      </div>

      {/* ── 2. The real payload for a real account ────────────────────────── */}
      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4">
        <div>
          <h3 className="text-base font-bold text-foreground">
            Your actual open_wallet payload
          </h3>
          <p className="text-xs text-muted-foreground mt-1">
            Reconstructs the request we would send for a real, existing customer from their
            stored record — including the real <code className="text-micro">transactionTrackingRef</code>,
            which 9PSB can look up in their own logs. <strong>Sends nothing to 9PSB.</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1 flex-1 min-w-[220px]">
            <span className="text-xs text-muted-foreground">
              User ID (leave blank for your own account)
            </span>
            <input
              value={payloadUserId}
              onChange={(e) => setPayloadUserId(e.target.value)}
              placeholder="your own account"
              className="w-full px-3 py-2 rounded-xl border border-border bg-background text-sm"
            />
          </label>
          <button
            onClick={loadPayload}
            disabled={payloadBusy}
            className="px-4 py-2 rounded-xl bg-primary-fill text-primary-foreground text-sm font-semibold disabled:opacity-50"
          >
            {payloadBusy ? "Loading…" : "Show payload"}
          </button>
        </div>
        <p className="text-micro text-muted-foreground">
          Values are shown in full for your own account and masked for anyone else — 9PSB
          hold the values already; what is in dispute is the format and the gender code.
        </p>

        {payloadError && <p className="text-sm text-destructive">{payloadError}</p>}

        {payloadResult && (
          <div className="space-y-3">
            <div
              className={`rounded-xl p-3 border ${
                payloadResult.wouldSendToProvider
                  ? "bg-sky-50 border-sky-200"
                  : "bg-amber-50 border-amber-200"
              }`}
            >
              <p className="text-xs font-semibold text-foreground">
                {payloadResult.wouldSendToProvider
                  ? "This customer's request WOULD reach 9PSB — so any rejection is theirs."
                  : "This request would NOT reach 9PSB — our own code stops it first, so 9PSB " +
                    "have never seen a request for this customer."}
              </p>
              {(payloadResult.blockedBy ?? []).length > 0 && (
                <p className="text-xs text-muted-foreground mt-1">
                  Blocked by: {payloadResult.blockedBy.join("; ")}
                </p>
              )}
            </div>

            <div className="rounded-xl bg-muted/50 border border-border/60 p-3 space-y-1">
              <p className="text-xs font-semibold text-foreground">Gender</p>
              <p className="text-xs text-muted-foreground">
                Stored as{" "}
                <code className="text-micro">
                  {JSON.stringify(payloadResult.genderResolution?.storedValue)}
                </code>{" "}
                → sent on the wire as{" "}
                <code className="text-micro font-bold">
                  {payloadResult.genderResolution?.onTheWire ?? "not sent"}
                </code>{" "}
                {payloadResult.genderResolution?.jsonType && (
                  <>(JSON {payloadResult.genderResolution.jsonType})</>
                )}
              </p>
              <p className="text-xs text-muted-foreground">{payloadResult.genderResolution?.note}</p>
            </div>

            {payloadResult.note && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-3">
                {payloadResult.note}
              </p>
            )}

            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-semibold text-foreground">
                  Payload — send this to 9PSB
                </span>
                <button
                  onClick={() => copy("payload", JSON.stringify(payloadResult.payload, null, 2))}
                  className="px-2 py-1 rounded-lg border border-border text-micro font-semibold text-muted-foreground hover:bg-accent"
                >
                  {copied === "payload" ? "Copied" : "Copy JSON"}
                </button>
              </div>
              <pre className="text-micro bg-muted rounded-xl p-3 overflow-auto max-h-72 text-foreground">
                {JSON.stringify(payloadResult.payload, null, 2)}
              </pre>
            </div>
          </div>
        )}
      </div>

      {/* ── 3. Gender probe ───────────────────────────────────────────────── */}
      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4">
        <div>
          <h3 className="text-base font-bold text-foreground">
            open_wallet gender probe (their item 5)
          </h3>
          <p className="text-xs text-muted-foreground mt-1">
            Sends 9PSB an <code className="text-micro">open_wallet</code> request with{" "}
            <strong>no gender</strong> and shows their unedited answer. This is the response
            body they asked for — and if they accept it, the field is not mandatory and we can
            stop stranding customers whose BVN record has no gender.
          </p>
        </div>

        <div className="rounded-xl bg-destructive/5 border border-destructive/20 p-3">
          <p className="text-xs text-destructive font-semibold">
            Use one of 9PSB's sandbox test BVNs — never a real customer's.
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            The request is invalid by design, so it should be rejected. But if 9PSB accept it,
            a sandbox wallet will have been opened against whatever BVN you supply. Sandbox
            only: this is disabled unless <code className="text-micro">ALLOW_TEST_MODE=true</code>.
          </p>
        </div>

        {/*
          * The variable under test. 9PSB have now confirmed gender IS mandatory, so the
          * question changed: it is no longer "is the field required" but "which VALUES do
          * you actually accept". Their spec says 0 = Male, 1 = Female — and if their
          * validator uses a falsy check, the integer 0 reads as absent and every male
          * customer is rejected. Run all three and compare.
          */}
        <div className="space-y-2">
          <span className="text-xs font-semibold text-foreground">Gender value to send</span>
          <div className="flex flex-wrap gap-2">
            {[
              { v: "", label: "Omit the field" },
              { v: "0", label: "0 — Male (number)", n: true },
              { v: "1", label: "1 — Female (number)", n: true },
              { v: "M", label: '"M" (string)' },
            ].map((g) => (
              <button
                key={g.label}
                onClick={() => setProbeInput({ ...probeInput, gender: g.v, genderAsNumber: !!g.n })}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                  probeInput.gender === g.v
                    ? "bg-primary-fill text-primary-foreground border-primary"
                    : "border-border text-muted-foreground hover:bg-accent"
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>
          <p className="text-micro text-muted-foreground">
            Run <strong>1</strong> then <strong>0</strong>. If 1 succeeds and 0 fails, 9PSB is
            treating the integer zero as a missing field — which rejects every male customer.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {[
            { k: "bvn", label: "Test BVN (11 digits)", ph: "22222222222" },
            { k: "dateOfBirth", label: "Date of birth (dd/MM/yyyy)", ph: "12/05/1990" },
            { k: "phoneNo", label: "Phone", ph: "08030000000" },
            { k: "lastName", label: "Surname", ph: "PROBE" },
            { k: "otherNames", label: "Other names", ph: "DIAGNOSTIC" },
            { k: "email", label: "Email", ph: "probe@example.com" },
          ].map((f) => (
            <label key={f.k} className="space-y-1">
              <span className="text-xs text-muted-foreground">{f.label}</span>
              <input
                value={(probeInput as any)[f.k]}
                onChange={(e) => setProbeInput({ ...probeInput, [f.k]: e.target.value })}
                placeholder={f.ph}
                className="w-full px-3 py-2 rounded-xl border border-border bg-background text-sm"
              />
            </label>
          ))}
        </div>

        <button
          onClick={runProbe}
          disabled={probeBusy}
          className="px-4 py-2 rounded-xl bg-primary-fill text-primary-foreground text-sm font-semibold disabled:opacity-50"
        >
          {/*
            * The label names what will actually be sent. It read "Send gender-less
            * open_wallet" after the value selector was added, which was left over from
            * when the probe could only omit the field — so the button contradicted the
            * selector directly above it and an operator could not tell what they were
            * about to do.
            */}
          {probeBusy
            ? "Sending to 9PSB…"
            : probeInput.gender === ""
              ? "Send open_wallet with NO gender"
              : `Send open_wallet with gender=${
                  probeInput.genderAsNumber ? probeInput.gender : `"${probeInput.gender}"`
                }`}
        </button>

        {probeError && <p className="text-sm text-destructive">{probeError}</p>}

        {probeResult && (
          <div className="space-y-3">
            <div
              className={`rounded-xl p-3 border ${
                probeResult.providerAcceptedWithoutGender
                  ? "bg-emerald-50 border-emerald-200"
                  : "bg-sky-50 border-sky-200"
              }`}
            >
              <p className="text-xs font-semibold text-foreground">{probeResult.verdict}</p>
            </div>

            <div className="text-xs text-muted-foreground space-y-1">
              <p>
                <span className="font-semibold text-foreground">Tracking ref:</span>{" "}
                <code className="text-micro">{probeResult.trackingRef}</code>
              </p>
              <p>
                <span className="font-semibold text-foreground">Fields sent:</span>{" "}
                {(probeResult.sentFields ?? []).join(", ")}
              </p>
              <p>
                <span className="font-semibold text-foreground">Gender on the wire:</span>{" "}
                {probeResult.genderSent ? (
                  <code className="text-micro">
                    {probeResult.genderSent.onTheWire} (JSON {probeResult.genderSent.jsonType})
                  </code>
                ) : (
                  <span className="text-destructive font-semibold">field omitted</span>
                )}
              </p>
              <p>
                <span className="font-semibold text-foreground">HTTP:</span>{" "}
                {probeResult.httpStatus}
              </p>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-semibold text-foreground">
                  9PSB's response — send this to them
                </span>
                <button
                  onClick={() =>
                    copy("response", JSON.stringify(probeResult.providerResponse, null, 2))
                  }
                  className="px-2 py-1 rounded-lg border border-border text-micro font-semibold text-muted-foreground hover:bg-accent"
                >
                  {copied === "response" ? "Copied" : "Copy JSON"}
                </button>
              </div>
              <pre className="text-micro bg-muted rounded-xl p-3 overflow-auto max-h-64 text-foreground">
                {JSON.stringify(probeResult.providerResponse, null, 2)}
              </pre>
            </div>
          </div>
        )}
      </div>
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
  //  1. useAuth relies on OIDC, which is not configured on this deployment (Railway)
  //  2. /api/admin/session checks both the DB-level admin flag AND the OTP verified flag
  //  3. This correctly handles the Vercel→Railway cross-origin session cookie flow
  const [adminSessionState, setAdminSessionState] = React.useState<"checking" | "ok" | "redirect">("checking");
  /**
   * The signed-in officer's staffing record, for the identity badge.
   *
   * Null until the session check answers, and null for an admin who has no staffing record yet — the
   * badge then renders nothing rather than a placeholder, because a visible gap is something somebody
   * fixes and "—" is something everybody ignores.
   */
  const [staffIdentity, setStaffIdentity] = React.useState<{
    /**
     * The staff ACCOUNT id — what the server records as the acting officer.
     *
     * Distinct from `staffId`, which is the human-readable badge ("PP0405"). Every admin write is
     * attributed to this, so it is also what the console has to compare against to know which queue
     * items are its own.
     */
    accountId: string | null;
    staffId: string | null;
    fullName: string | null;
    department: string | null;
    email: string | null;
    roles: string[];
  }>({ accountId: null, staffId: null, fullName: null, department: null, email: null, roles: [] });

  React.useEffect(() => {
    let cancelled = false;
    const checkSession = async () => {
      try {
        // The signed bearer token carries identity across origins. The `?userId=`
        // form this used required no authentication on the server side.
        // The signed STAFF bearer carries identity across origins (Safari drops the cookie).
        const staffToken = sessionStorage.getItem("staffToken") || "";
        /*
         * `${API_BASE}`, not a hardcoded host — resolves same-origin, cross-origin, and the env
         * override in one place, so a preview build checks its own backend, not production.
         */
        const r = await fetch(`${API_BASE}/api/admin/session`, {
          credentials: "include",
          headers: staffToken ? { "X-Staff-Token": staffToken } : {},
        });
        const data = await r.json();
        if (cancelled) return;
        if (data.ok) {
          setAdminSessionState("ok");
          /*
           * The staffing identity rides along on the session check.
           *
           * No second request: this is the one call the console already makes on mount, so the badge
           * cannot show a stale staff ID after signing in as somebody else — which a separately
           * cached query could.
           */
          setStaffIdentity({
            accountId: typeof data.userId === "string" ? data.userId : null,
            staffId: typeof data.staffId === "string" ? data.staffId : null,
            fullName: typeof data.fullName === "string" ? data.fullName : null,
            department: typeof data.department === "string" ? data.department : null,
            email: typeof data.email === "string" ? data.email : null,
            roles: Array.isArray(data.roles) ? data.roles : [],
          });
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
  // Staff roles (the new standalone identity vocabulary). Least-privilege default.
  const [inviteRole, setInviteRole] = useState<string>("support");
  /*
   * The staffing details, set by the ISSUING super-admin rather than collected on the acceptance form.
   *
   * A staffing record is issued by the organisation: somebody choosing their own department on a signup
   * page is not a control, and department is what a compliance export groups by. Both are required —
   * the server refuses an invitation without them, so an admin can never come into existence with no
   * staff record and therefore no attributable identity in the audit trail.
   */
  const [inviteFullName, setInviteFullName] = useState("");
  const [inviteDepartment, setInviteDepartment] = useState("");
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
  const [notifImageUrl, setNotifImageUrl] = useState("");
  const [notifLinkUrl, setNotifLinkUrl] = useState("");
  // ── Rich broadcast composer ─────────────────────────────────────────────────
  const [notifCategory, setNotifCategory] = useState<"MONEY" | "SECURITY" | "ACCOUNT" | "NEWS">("NEWS");
  const [notifIcon, setNotifIcon] = useState("gift");
  const [notifSummary, setNotifSummary] = useState("");
  const [notifActionType, setNotifActionType] = useState<"NONE" | "INTERNAL_ROUTE" | "EXTERNAL_URL">("NONE");
  const [notifActionTarget, setNotifActionTarget] = useState("");
  const [notifActionLabel, setNotifActionLabel] = useState("");
  const [notifInApp, setNotifInApp] = useState(true);
  const [notifPush, setNotifPush] = useState(true);
  // Audience filters. Empty string means "no filter", which is why these are strings.
  const [audTiers, setAudTiers] = useState<number[]>([]);
  const [audMinBalance, setAudMinBalance] = useState("");
  const [audMaxBalance, setAudMaxBalance] = useState("");
  const [audUsdCard, setAudUsdCard] = useState<"" | "with" | "without">("");
  const [audPreview, setAudPreview] = useState<{ total: number; description: string } | null>(null);
  const [audPreviewError, setAudPreviewError] = useState<string | null>(null);
  const [notifUserSearch, setNotifUserSearch] = useState("");
  const [liveChatFilter, setLiveChatFilter] = useState<ChatTicketFilter>("all");
  const [expandedMsg, setExpandedMsg] = useState<number | null>(null);
  const [selectedUserForAdmin, setSelectedUserForAdmin] = useState<any | null>(null);
  const [showAdminConfirm, setShowAdminConfirm] = useState(false);
  const [adminAction, setAdminAction] = useState<"grant" | "revoke">("grant");
  const [searchResultUser, setSearchResultUser] = useState<any | null>(null);
  /*
   * ── ROLES COME FROM THE STAFF SESSION ───────────────────────────────────────
   *
   * These four booleans gate the entire sidebar, and they used to be read off `useAuth()`, i.e. off
   * `GET /api/auth/user` — a CUSTOMER endpoint, behind the customer session gate, serving a `users`
   * row.
   *
   * The console no longer has a customer session. The staff-identity cutover moved admin login to
   * `/api/staff/auth/*` and stopped every admin route reading the `users` table, which was right — but
   * this line was left pointing at the old source. So `/api/auth/user` answered 401, `useAuth()`
   * returned null (it maps 401 to "nobody" without surfacing an error), all four flags went false,
   * and every role-gated tab silently vanished: Cards, Bill catalogue, Kill switches, Fraud, Risk,
   * Compliance, Email, Staff members. A super admin was left with only the ungated tabs and a badge
   * reading "Administrator", which looks exactly like things having been deleted.
   *
   * `/api/admin/session` — already fetched above, on mount, for the session guard — returns the real
   * `staff_accounts.roles`. Deriving from it is also the only version of this that cannot drift from
   * the server: the mapping below is `flagsFromStaffRoles` in `staff/staffAdminBridge.ts`, role for
   * role, and the nav's `isSuperAdmin || isCardAdmin` expressions then match `requireAdminRole`'s
   * predicates exactly.
   *
   * Note `isCardAdmin` is the **technical** role, not a "cards" role. Guessing `includes("cards")`
   * here would leave Card Support hidden for the people whose job it is.
   */
  const staffRoles = staffIdentity.roles;
  const isSuperAdmin = staffRoles.includes("super_admin");
  const isCardAdmin = staffRoles.includes("technical");
  const isComplianceAdmin = staffRoles.includes("compliance");
  /*
   * Needed for the Inbound Log tab, which is the one Email screen a Support Admin can reach —
   * `email.inbound.read` is held by the support role, while every other Email permission is
   * super-admin only. See the gating note on the Email tabs.
   */
  const isSupportAdmin = staffRoles.includes("support");
  /**
   * The category Compose should open with, set by "Compose to this audience" on the Audiences screen.
   *
   * Held here rather than in a URL parameter because the admin console is a single page with a `tab`
   * state, and threading one screen's intent through the router would mean a reload could resurrect a
   * category an operator did not just pick.
   */
  const [emailComposeCategory, setEmailComposeCategory] = useState<string | undefined>(undefined);
  const SUPER_ADMIN_ID = "61070832";

  // ── In-admin navigation depth tracker ─────────────────────────
  const [historyDepth, setHistoryDepth] = useState(0);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  /** The transaction whose forensic trace is open, if any. Drilled into from the transactions tab. */
  const [traceTxId, setTraceTxId] = useState<number | null>(null);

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

  /*
   * Record-only reconciliation for a stuck pending transfer whose customer was already made
   * whole elsewhere. Moves NO money — it only marks the row failed/refunded so it leaves the
   * review queue. Its own dialog (not the shared ConfirmDialog) because it needs a mandatory
   * reason AND an explicit acknowledgement before it can run.
   */
  const [resolveTransfer, setResolveTransfer] = useState<{ id: number; name?: string; amount?: number } | null>(null);
  const [resolveReason, setResolveReason] = useState("");
  const [resolveAck, setResolveAck] = useState(false);
  const resolveTransferMut = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) =>
      apiRequest("POST", `/api/admin/transfers/${id}/resolve-refunded-elsewhere`, { reason, acknowledgeAlreadyRefunded: true }),
    onSuccess: async (res: any) => {
      const data = await res.json().catch(() => ({}));
      toast({ title: "Transfer reconciled", description: data?.message || "Marked failed. No money was moved." });
      setResolveTransfer(null);
      setResolveReason("");
      setResolveAck(false);
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transfers/pending"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transactions"] });
    },
    onError: (e: any) => toast({ title: "Could not reconcile", description: e.message, variant: "destructive" }),
  });

  /*
   * The old support queue query lived here, fetching /api/admin/support whenever
   * the Support tab opened. Nothing rendered it: the tab renders <SupportCenter />,
   * and supportMsgs only fed filteredMsgs / openCount / resolvedCount, none of
   * which appeared in any JSX. So every visit to Support made a request to a
   * replaced table and threw the answer away. Removed with the endpoint.
   */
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
    enabled: tab === "cards-settings" && isSuperAdmin,
  });

  const { data: cardTxsData, isLoading: cardTxsLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/card-transactions"],
    enabled: tab === "cards-settings" && isSuperAdmin,
  });

  /**
   * The FX conversion ledger.
   *
   * Each row carries the rate the conversion was EXECUTED at, read from the
   * snapshot stored on the transaction rather than recomputed at the current
   * rate — so changing the rate below does not silently restate history.
   */
  const { data: fxConversions, isLoading: fxConversionsLoading } = useQuery<{
    conversions: Array<{
      id: number;
      reference: string;
      customer: string;
      email: string | null;
      cardId: string;
      amountNgn: string | null;
      amountUsd: string;
      fxRate: string | null;
      fxBaseRate: string | null;
      fxMarkupRate: string | null;
      fxSpreadNgn: string | null;
      status: string;
      createdAt: string | null;
    }>;
    totals: { count: number; ngnConverted: number; usdCredited: number; fxSpreadNgn: number };
  }>({
    queryKey: ["/api/admin/cards/fx-conversions"],
    enabled: tab === "cards-settings" && isSuperAdmin,
  });

  /*
   * Draft state for the FX inputs.
   *
   * Uncontrolled-until-edited: an input bound directly to the query data resets
   * whatever the admin is typing every time the query refetches, which for a rate
   * field means a half-typed number can be submitted.
   */
  const [fxDraft, setFxDraft] = useState<Record<string, string>>({});
  const fxSetting = (key: string) => (cardSettingsData ?? []).find((s: any) => s.key === key);
  const fxValue = (key: string) => fxDraft[key] ?? fxSetting(key)?.value ?? "";
  const fxBaseNum = parseFloat(fxValue("fx_base_rate")) || 0;
  const fxMarkupNum = parseFloat(fxValue("fx_markup_rate")) || 0;
  const fxEffective = fxBaseNum * (1 + fxMarkupNum);
  /*
   * ── THE WITHDRAWAL DIRECTION, WHICH INHERITS WHEN UNSET ─────────────────────
   *
   * The inheritance rule is the server's (`getFxConfig` in cards/fx.ts), and this mirrors it so the
   * panel can state what is IN EFFECT rather than only what is stored. A blank withdrawal field
   * does not mean "no rate", and an operator who read it that way would either set a redundant
   * value or believe withdrawals were unpriced.
   *
   * Each key falls back independently, matching the server: setting only the rate and inheriting
   * the spread is a complete configuration.
   *
   * `Number.isFinite` rather than `|| 0`, because a withdrawal spread of exactly 0 is a legitimate
   * setting — it passes the wholesale rate through — and `|| 0` cannot tell that from unset.
   */
  const fxWithdrawalBaseRaw = parseFloat(fxValue("fx_withdrawal_base_rate"));
  const fxWithdrawalMarkupRaw = parseFloat(fxValue("fx_withdrawal_markup_rate"));
  const fxWithdrawalBaseSet = Number.isFinite(fxWithdrawalBaseRaw) && fxWithdrawalBaseRaw > 0;
  const fxWithdrawalMarkupSet = Number.isFinite(fxWithdrawalMarkupRaw) && fxWithdrawalMarkupRaw >= 0;
  const fxWithdrawalInherited = !fxWithdrawalBaseSet && !fxWithdrawalMarkupSet;
  const fxWithdrawalBaseNum = fxWithdrawalBaseSet ? fxWithdrawalBaseRaw : fxBaseNum;
  const fxWithdrawalMarkupNum = fxWithdrawalMarkupSet ? fxWithdrawalMarkupRaw : fxMarkupNum;
  /*
   * What a customer RECEIVES per dollar: the fee is deducted from the proceeds rather than folded
   * into the rate, so this is `rate × (1 − spread)` and not `rate × (1 + spread)`. Getting that
   * sign wrong is the easiest way to make this panel disagree with `quoteUsdToNgn`.
   */
  const fxWithdrawalEffective = fxWithdrawalBaseNum * (1 - fxWithdrawalMarkupNum);

  /*
   * ── THE DEAD CARD-SUPPORT CODE THAT USED TO SIT HERE IS GONE ────────────────
   *
   * Five queries and two mutations — `cardSupportCards`, `cardSupportTxs`, `cardSearchResults`,
   * `cardDisputesData`, `initiateChargebackMutation` and `cardReversalMutation` — were declared here
   * and rendered by NOTHING. They had been written for a per-customer card screen that was never
   * built, so the capability existed in the bundle, ran on no page, and made the Cards tab look
   * wired when it was not.
   *
   * `components/admin/CardSupportPanel.tsx` now does this job properly and owns its own queries, so
   * keeping these would be two implementations of one screen, one of them unreachable. They were
   * also the reason `tab === "cards"` still appeared in this file after the tab was split three ways,
   * which is how the compiler found them.
   *
   * The chargeback CREATE mutation went with them: raising a dispute belongs on the dispute console,
   * which is still not built, and a button that existed nowhere was not protecting anybody. The GET
   * list endpoint is recorded in the wiring audit's OPS_ONLY for the same reason — open disputes for
   * a customer DO surface, in Card Support, via the search response.
   */

  const cardSettingMutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: string }) =>
      apiRequest("PATCH", `/api/admin/card-settings/${key}`, { value }),
    onSuccess: () => { refetchCardSettings(); toast({ title: "Updated", description: "Card setting saved." }); },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed", variant: "destructive" }),
  });

  /*
   * There is no purge mutation, and no endpoint behind it.
   *
   * `DELETE /api/admin/users/bulk-delete` and the "Purge Non-Admin Users" button that called it
   * are both gone. A one-click, irreversible "delete every customer and their transactions" is a
   * mis-click away from ending the business, and a confirmation dialog does not make owning that
   * button reasonable. Removing only the button would have left the route reachable by anybody
   * with an admin session — see the note in api-server routes.ts for why erasure belongs in the
   * account lifecycle instead.
   */

  const { data: revenueAnalytics, isLoading: revenueLoading } = useQuery<{
    daily: Array<{ date: string; volume: number; count: number }>;
    services: Array<{ name: string; volume: number }>;
    /*
     * `totalProfit` and `totalProviderCost` are computed by the server and were missing from
     * this type, so they were silently dropped and never rendered. The tab therefore showed
     * gross fees under a label that reads like earnings, while the real margin — which the
     * endpoint already returns — was discarded on arrival.
     */
    summary: {
      totalVolume: number;
      totalCount: number;
      totalRevenue: number;
      /** Cost of revenue, derived so gross − cost === profit. */
      totalProviderCost: number;
      /** Raw total handed to providers, pass-throughs included. Not the cost of revenue. */
      providerSettlement: number;
      totalProfit: number;
      avgTransaction: number;
    };
  }>({
    queryKey: ["/api/admin/revenue/analytics"],
    enabled: tab === "revenue",
    staleTime: 5 * 60 * 1000,
  });

  /*
   * The financial position: customer money and PulsePay's money, kept apart.
   *
   * `financialPosition()` was fully built, finance-gated and correct, and nothing in the
   * console called it. So the only money figures an operator could see were the 30-day
   * revenue ones — and the single most important number in a wallet business, how much
   * customer float is being held, appeared nowhere at all.
   *
   * Every figure arrives with the SQL that produced it (`source`) and a note explaining what
   * it is and is not. That is rendered rather than dropped: a money screen whose numbers
   * cannot be traced is a screen people stop trusting, which is how the question "is this
   * revenue even real" gets asked in the first place.
   */
  const { data: position, isLoading: positionLoading } = useQuery<{
    customerFunds: Record<string, any>;
    platformIncome: Record<string, any>;
    flow: Record<string, any>;
    integrity: Record<string, any>;
  }>({
    queryKey: ["/api/admin/financial-position"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/financial-position`, { credentials: "include" });
      if (!r.ok) throw new Error("Could not compute the financial position.");
      return r.json();
    },
    enabled: tab === "revenue",
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  /*
   * The fee ledger rows themselves.
   *
   * Also orphaned: `/api/admin/revenue` returned the most recent 200 `platform_revenue` rows
   * and nothing called it, so the only way to see the individual fees behind the totals was to
   * query the database. Those rows are the most direct possible answer to "is this revenue
   * real" — each one is a fee that was charged, what it was for, and when.
   */
  const { data: ledger } = useQuery<{
    rows: Array<{ id: number; type: string; amount: string; description: string | null; createdAt: string | null }>;
    totalRowCount: number;
  }>({
    queryKey: ["/api/admin/revenue"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/revenue`, { credentials: "include" });
      if (!r.ok) throw new Error("Could not load the fee ledger.");
      return r.json();
    },
    enabled: tab === "revenue",
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  /*
   * The outstanding fraud count, for the tab badge.
   *
   * Not gated on `tab === "fraud"`, for the same reason as the security-event count below: a
   * badge whose only job is to tell an operator that somebody is blocked and waiting is
   * useless if it only appears once they have already opened the screen.
   *
   * Compliance-gated on the server, so this is only fetched for an admin who can act on it —
   * otherwise every support admin would get a 404 on every page load.
   */
  /*
   * At page level, not inside RiskPanel, so the badge is live while another tab is open — the
   * same reasoning as the support and fraud counts. A queue you have to open to discover is a
   * queue people wait in.
   *
   * Counts `openUnusual`, not `open`: the shipped naira thresholds match Tier 2's own limits, so
   * `open` includes every compliant power user and a badge showing it would read as an alarm
   * that never clears — which trains people to ignore the badge.
   */
  const { data: riskSummary } = useQuery<{ openUnusual: number }>({
    queryKey: ["/api/admin/risk/summary"],
    queryFn: async () => (await apiRequest("GET", `/api/admin/risk/summary`)).json(),
    refetchInterval: 30000,
  });

  const { data: fraudSummary } = useQuery<{ totals: { awaitingReview: number } }>({
    queryKey: ["/api/admin/fraud/summary"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/fraud/summary`, { credentials: "include" });
      if (!r.ok) throw new Error("fraud summary unavailable");
      return r.json();
    },
    enabled: isSuperAdmin || isComplianceAdmin,
    staleTime: 60 * 1000,
    retry: false,
  });

  /*
   * Only the outstanding COUNT is fetched here. The list itself moved into
   * `SecurityEventLog`, which owns its own filter, pagination and selection state.
   *
   * Deliberately NOT gated on `tab === "security"`, unlike every other query in this file.
   * The point of the badge is to tell an operator that something needs attention while they
   * are looking at a different tab — which is the job the emailed alerts were doing. A count
   * that only loads once you are already on the page cannot do it.
   */
  const { data: securitySummary } = useQuery<SecurityEventSummary>({
    queryKey: ["/api/admin/security-events/summary"],
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/security-events/summary`)).json(),
    staleTime: 60 * 1000,
    refetchInterval: 60_000,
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
    copyText(generatedUrl)
      .then(() => {
        setCopiedInvite(true);
        setTimeout(() => setCopiedInvite(false), 2000);
      })
      // The URL is rendered on screen beside this button, so there is something to fall
      // back to; what mattered was not leaving a rejected promise unhandled.
      .catch(() => {});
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

  const [newBanner, setNewBanner] = useState({ title: "", message: "", bgColor: "#6366f1", textColor: "#ffffff", imageUrl: "", ctaText: "", ctaUrl: "", previewUrl: "", placement: "home", ctaType: "screen", ctaDestination: "" });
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
    onSuccess: () => { refreshBanners(); setNewBanner({ title: "", message: "", bgColor: "#6366f1", textColor: "#ffffff", imageUrl: "", ctaText: "", ctaUrl: "", previewUrl: "", placement: "home", ctaType: "screen", ctaDestination: "" }); toast({ title: "Banner created" }); },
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



  /**
   * Count the audience before sending to it.
   *
   * Explicitly a button rather than a live query on every keystroke. The count is a database
   * scan over the customer table, and firing it per character would make composing a broadcast
   * the most expensive thing the admin console does. It also makes previewing a deliberate act,
   * which is the point — an audience nobody previewed is an audience nobody checked.
   */
  const previewAudienceMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/admin/notifications/audience", {
        kycTiers: audTiers.length ? audTiers : undefined,
        minBalance: audMinBalance === "" ? undefined : Number(audMinBalance),
        maxBalance: audMaxBalance === "" ? undefined : Number(audMaxBalance),
        usdCard: audUsdCard || undefined,
      });
      return res.json() as Promise<{ ok: boolean; total: number; description: string; message?: string }>;
    },
    onSuccess: (data) => {
      setAudPreviewError(null);
      setAudPreview({ total: data.total, description: data.description });
    },
    onError: (e: any) => {
      // Shown inline rather than as a toast: an inverted balance range is a filter mistake, and
      // the message belongs next to the filters that caused it.
      setAudPreview(null);
      setAudPreviewError(e?.message || "Could not count this audience.");
    },
  });

  const sendNotifMutation = useMutation({
    mutationFn: async (data: Record<string, any>) => {
      const res = await apiRequest("POST", "/api/admin/notifications/send", data);
      return res.json() as Promise<{ ok: boolean; sent: number; audience?: string; broadcastId?: string }>;
    },
    onSuccess: (data) => {
      const count = data?.sent ?? 1;
      toast({
        title: "✅ Broadcast dispatched",
        // Names the audience, not just the count. "Delivered to 4,812 users" does not tell an
        // admin whether it went to the group they meant.
        description: `${count} recipient${count !== 1 ? "s" : ""}${data?.audience ? ` — ${data.audience}` : ""}.`,
      });
      setNotifTitle(""); setNotifBody(""); setNotifUserId(""); setNotifUserSearch(""); setNotifTarget("all"); setNotifType("info");
      setNotifSummary(""); setNotifActionTarget(""); setNotifActionLabel(""); setNotifActionType("NONE");
      setAudPreview(null);
    },
    onError: (e: any) => toast({ title: "Error", description: e?.message || "Could not send notification.", variant: "destructive" }),
  });

  const { data: adminInvitesList = [], refetch: refetchInvites } = useQuery<any[]>({
    queryKey: ["/api/staff/invites"],
    queryFn: async () => {
      const d = await (await apiRequest("GET", "/api/staff/invites")).json();
      return d.invites ?? [];
    },
    enabled: isSuperAdmin && tab === "admin-members",
  });

  // ── Pricing Tiers & Referrals ───────────────────────────────────────────────
  const [editingTier, setEditingTier] = useState<any>(null);
  const [showTierForm, setShowTierForm] = useState(false);
  const [tierForm, setTierForm] = useState({ label: "", minAmount: "", maxAmount: "", standardFee: "", tokenFee: "", sortOrder: "0", isActive: true });
  /*
   * Per-bracket price being typed, keyed by bracket id.
   *
   * The brackets themselves are fixed — the operator's job on this screen is to enter the PRICE for
   * each amount range, so the price is edited in place on the row rather than by opening a form that
   * also exposes the boundaries. An absent entry means "not being edited", so the row falls back to
   * the stored value and a save posts only what changed.
   */
  const [bracketPrice, setBracketPrice] = useState<Record<number, string>>({});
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

  /* ── Referrals tab ──────────────────────────────────────────────────────────
   * The queue of cash rewards awaiting a payout decision, plus the code search
   * that resolves a referral code to the customer who owns it.
   */
  const [referralStatusFilter, setReferralStatusFilter] = useState<string>("earned");
  const [referralCodeQuery, setReferralCodeQuery] = useState("");
  const [referralCodeSubmitted, setReferralCodeSubmitted] = useState("");
  const [referralRejectId, setReferralRejectId] = useState<number | null>(null);
  /*
   * Drafts for the three editable referral amounts.
   *
   * `null` means "not being edited", so the input shows the live server value and the
   * Save button is not offered. Holding a draft string rather than seeding state from the
   * query avoids the usual trap of a field that stops tracking the server once loaded —
   * and it means a value changed by another admin appears immediately unless this admin
   * is mid-edit.
   */
  /*
   * A revealed contact, held only in memory and only for the customer it was revealed for.
   *
   * Keyed by user id so switching to another customer cannot show the previous one's
   * details, and never written to storage: the whole point is that seeing this is a
   * deliberate, recorded act rather than something that lingers.
   */
  const [revealedContact, setRevealedContact] = useState<{
    userId: string;
    phone: string | null;
    accountNumber: string | null;
  } | null>(null);
  const [showRevealDialog, setShowRevealDialog] = useState(false);
  const [revealPassword, setRevealPassword] = useState("");
  const [revealReason, setRevealReason] = useState("");

  const [referralRewardDraft, setReferralRewardDraft] = useState<string | null>(null);
  const [referralThresholdDraft, setReferralThresholdDraft] = useState<string | null>(null);
  const [referralBudgetDraft, setReferralBudgetDraft] = useState<string | null>(null);
  const [referralRejectReason, setReferralRejectReason] = useState("");

  const { data: referralQueue, isLoading: referralQueueLoading, refetch: refetchReferralQueue } = useQuery<any>({
    queryKey: ["/api/admin/referrals", referralStatusFilter],
    queryFn: async () => {
      const r = await apiRequest("GET", `/api/admin/referrals?status=${encodeURIComponent(referralStatusFilter)}`);
      return r.json();
    },
    enabled: tab === "referrals",
  });
  const referralSummary = referralQueue?.summary;

  const { data: referralCodeResult, isLoading: referralSearchLoading, error: referralSearchError } = useQuery<any>({
    queryKey: ["/api/admin/referrals/search", referralCodeSubmitted],
    queryFn: async () => {
      const r = await apiRequest("GET", `/api/admin/referrals/search?code=${encodeURIComponent(referralCodeSubmitted)}`);
      if (!r.ok) throw new Error((await r.json()).message || "Referral code not found");
      return r.json();
    },
    enabled: tab === "referrals" && referralCodeSubmitted.length > 0,
    retry: false,
  });

  const refreshReferralViews = () => {
    refetchReferralQueue();
    queryClient.invalidateQueries({ queryKey: ["/api/admin/referrals/search"] });
  };

  const approveReferralMutation = useMutation({
    mutationFn: async (id: number) => {
      const r = await apiRequest("POST", `/api/admin/referrals/${id}/approve`, {});
      const body = await r.json();
      if (!r.ok) throw new Error(body.message || "Could not pay this referral");
      return body;
    },
    onSuccess: (data) => {
      refreshReferralViews();
      toast({
        title: "Referral paid",
        description: `₦${data.amountPerSideNgn} to each side — ₦${data.totalPaidNgn} total.`,
        variant: "success",
      });
    },
    onError: (e: any) => toast({ title: "Not paid", description: e.message, variant: "destructive" }),
  });

  const rejectReferralMutation = useMutation({
    mutationFn: async ({ id, reason }: { id: number; reason: string }) => {
      const r = await apiRequest("POST", `/api/admin/referrals/${id}/reject`, { reason });
      const body = await r.json();
      if (!r.ok) throw new Error(body.message || "Could not reject this referral");
      return body;
    },
    onSuccess: () => {
      refreshReferralViews();
      setReferralRejectId(null);
      setReferralRejectReason("");
      toast({ title: "Referral rejected", description: "No money was moved." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const approveReferralBatchMutation = useMutation({
    mutationFn: async (ids: number[]) => {
      const r = await apiRequest("POST", "/api/admin/referrals/approve-batch", { ids });
      const body = await r.json();
      if (!r.ok) throw new Error(body.message || "Could not pay these referrals");
      return body;
    },
    onSuccess: (data) => {
      refreshReferralViews();
      toast({
        title: `${data.paidCount} referral${data.paidCount === 1 ? "" : "s"} paid`,
        description: data.skippedCount > 0 ? `${data.skippedCount} skipped — see the list for why.` : undefined,
        variant: "success",
      });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  /* The auto-payout switch is just a bank_control, so it reuses the existing
   * super-admin-guarded PATCH /api/admin/controls/:key route. */
  const referralControlMutation = useMutation({
    mutationFn: async ({ key, value }: { key: string; value: string }) => {
      const r = await apiRequest("PATCH", `/api/admin/controls/${key}`, { value });
      const body = await r.json();
      if (!r.ok) throw new Error(body.message || "Could not update this setting");
      return body;
    },
    onSuccess: () => { refetchReferralQueue(); toast({ title: "Setting updated" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const createTierMutation = useMutation({
    mutationFn: async (data: any) => { const r = await apiRequest("POST", "/api/admin/pricing-tiers", data); return r.json(); },
    onSuccess: () => { refetchPricingTiers(); setShowTierForm(false); setTierForm({ label: "", minAmount: "", maxAmount: "", standardFee: "", tokenFee: "", sortOrder: "0", isActive: true }); toast({ title: "Pricing tier created" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });
  const updateTierMutation = useMutation({
    mutationFn: async ({ id, data }: { id: number; data: any }) => { const r = await apiRequest("PATCH", `/api/admin/pricing-tiers/${id}`, data); return r.json(); },
    // Clear the in-progress edits so each row falls back to the freshly stored price and the Save
    // buttons settle back to disabled, rather than staying lit against a value already saved.
    onSuccess: () => { refetchPricingTiers(); setEditingTier(null); setBracketPrice({}); toast({ title: "Price updated" }); },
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
    mutationFn: (id: number) => apiRequest("DELETE", `/api/staff/invites/${id}`, {}),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/staff/invites"] }); toast({ title: "Invitation revoked" }); },
    onError: () => toast({ title: "Error", description: "Could not revoke invitation.", variant: "destructive" }),
  });

  async function handleSendInvite(e: React.FormEvent) {
    e.preventDefault();
    setInviteError(""); setInviteSuccess("");
    /*
     * All three required before anything is sent. The server refuses an incomplete invitation, and
     * finding that out after pressing the button teaches nothing — the disabled state does.
     */
    if (!inviteEmail || !inviteFullName.trim() || !inviteDepartment) return;
    setInviteLoading(true);
    try {
      const res = await apiRequest("POST", "/api/staff/invites", {
        email: inviteEmail,
        roles: [inviteRole],
        fullName: inviteFullName,
        department: inviteDepartment,
      });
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
  /*
   * ── The Account Controls desk ──────────────────────────────────────────────
   *
   * `lookupAccount` is what the agent types; `lookupSubmitted` is what has actually been
   * asked for. Kept apart on purpose: resolving on every keystroke would fire nine requests
   * on the way to a ten-digit number, and the ninth is somebody else's account.
   */
  const [lookupAccount, setLookupAccount] = useState("");
  const [lookupSubmitted, setLookupSubmitted] = useState("");
  const [balanceAmount, setBalanceAmount] = useState("");
  const [balanceNote, setBalanceNote] = useState("");
  const [balanceMode, setBalanceMode] = useState<"credit" | "debit">("credit");
  const [creditType, setCreditType] = useState<"System Adjustment" | "Promotional Incentive" | "Reversal Settlement">("System Adjustment");
  const [showBalanceConfirm, setShowBalanceConfirm] = useState(false);
  const [showSuspendConfirm, setShowSuspendConfirm] = useState(false);
  /*
   * Which section of the customer control desk is showing. The desk carries the most
   * destructive controls in the console — wallet debits, suspension, PND, PIN reset — and
   * stacking them in one scroll meant an operator hunting for "grant name edit" scrolled
   * past "debit wallet". Splitting into four named tabs keeps each class of action on its
   * own surface: read the record, move money, restrict, or toggle features — one intent at
   * a time. Only used by the Account Controls view (withControls); the Users directory and
   * Customer 360 render the same record read-only and never see these tabs.
   */
  const [custTab, setCustTab] = useState<"profile-kyc" | "financial" | "security" | "features">("profile-kyc");
  /*
   * A single confirm gate for the control desk's direct actions.
   *
   * Every button here changes a real customer's account — grant name edit, override a KYC
   * tier, force a PIN reset, clear a device binding, re-enable services. They used to fire
   * on the first click, so a mis-tap on the wrong customer's record took effect with nothing
   * to catch it. Rather than a bespoke dialog per button, one gate holds the action to run
   * and the warning to show; `askConfirm` opens it and `ConfirmDialog` renders it. Cancel is
   * the default-focused, safe path.
   */
  const [deskConfirm, setDeskConfirm] = useState<
    | null
    | {
        title: string;
        description: ReactNode;
        confirmLabel?: string;
        tone?: "default" | "destructive";
        run: () => void;
      }
  >(null);
  const askConfirm = (cfg: NonNullable<typeof deskConfirm>) => setDeskConfirm(cfg);
  // Audit reason for the account-level card freeze/unfreeze control (min 5 chars, server-enforced).
  const [cardFreezeReason, setCardFreezeReason] = useState("");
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

  /*
   * The customer's virtual cards, for the Card Access control on the Security tab.
   *
   * Cards are NOT part of the /details payload (they are card-admin scoped and fetched
   * separately), so this is its own query. It gives the desk the current freeze state —
   * how many cards exist, how many are frozen, and how many were frozen by an admin — so
   * the operator can see what a freeze/unfreeze will actually touch before acting.
   */
  const { data: userCards, refetch: refetchUserCards } = useQuery<any[]>({
    queryKey: ["/api/admin/users", selectedUserId, "cards"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/users/${selectedUserId}/cards`, { credentials: "include" });
      if (!r.ok) throw new Error(`Failed to load cards (${r.status})`);
      return r.json();
    },
    enabled: !!selectedUserId,
  });

  /*
   * Load the customer's REAL service permissions into the Access Control boxes.
   *
   * ## The bug this fixes
   *
   * `permissions` was initialised to all-`true` and never hydrated from the loaded
   * customer. So the six Access Control checkboxes showed every service ticked for every
   * customer, including ones who had been restricted — and because the Save button posts
   * that same object to `PATCH /api/admin/users/:id/permissions`, an admin who opened a
   * restricted account and pressed Save silently **re-enabled every service** for them.
   * Nothing warned them, and the restriction reason went along for the ride.
   *
   * It was the only genuinely fabricated data in the admin panel, and it wrote to a live
   * endpoint, which is the combination that makes it worth fixing first.
   *
   * `!== false` rather than a plain read, because the columns default to true in the
   * schema and an older row may have nulls: absent means allowed, which is what the
   * server itself assumes.
   */
  const detailUser = userDetail?.user;
  useEffect(() => {
    if (!detailUser) return;
    setPermissions({
      canBuyAirtime: detailUser.canBuyAirtime !== false,
      canBuyData: detailUser.canBuyData !== false,
      canPayElectricity: detailUser.canPayElectricity !== false,
      canPayCableTV: detailUser.canPayCableTV !== false,
      canFundWallet: detailUser.canFundWallet !== false,
      canUseWallet: detailUser.canUseWallet !== false,
    });
    setRestrictionReason(detailUser.restrictionReason ?? "");
  }, [
    detailUser?.id,
    detailUser?.canBuyAirtime,
    detailUser?.canBuyData,
    detailUser?.canPayElectricity,
    detailUser?.canPayCableTV,
    detailUser?.canFundWallet,
    detailUser?.canUseWallet,
    detailUser?.restrictionReason,
  ]);

  /*
   * ── Admin passkeys ─────────────────────────────────────────────────────────
   *
   * Enrolment has to live inside the console, behind a session that is already
   * two-factor complete. That is also the bootstrap: the first key is registered while
   * OTP still works for this account, and admin_webauthn_required is only switched on
   * once every administrator holds one.
   */
  const { data: passkeyData, refetch: refetchPasskeys } = useQuery<{ credentials: any[]; secondFactor: string; enforcementOn: boolean }>({
    queryKey: ["/api/staff/webauthn/credentials"],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/api/staff/webauthn/credentials`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load passkeys");
      return res.json();
    },
  });
  const passkeys = passkeyData?.credentials ?? [];
  const [passkeyLabel, setPasskeyLabel] = useState("");
  const [passkeyBusy, setPasskeyBusy] = useState(false);

  const enrolPasskey = async () => {
    setPasskeyBusy(true);
    try {
      const optRes = await apiRequest("POST", "/api/staff/webauthn/register/options", {});
      const optData = await optRes.json();
      if (!optRes.ok) throw new Error(optData.message || "Could not start enrolment.");
      const response = await startRegistration({ optionsJSON: optData.options });
      const verifyRes = await apiRequest("POST", "/api/staff/webauthn/register/verify", {
        response,
        deviceLabel: passkeyLabel || undefined,
      });
      const verifyData = await verifyRes.json();
      if (!verifyRes.ok) throw new Error(verifyData.message || `Enrolment failed (${verifyData.reason ?? "unknown"}).`);
      setPasskeyLabel("");
      refetchPasskeys();
      toast({
        title: "Passkey registered",
        description: "Email codes are no longer accepted for your account — use this key to sign in.",
      });
    } catch (e: any) {
      toast({
        title: "Enrolment failed",
        description: e?.name === "NotAllowedError" ? "The request was cancelled or timed out." : (e?.message || "Could not register that device."),
        variant: "destructive",
      });
    } finally {
      setPasskeyBusy(false);
    }
  };

  const revokePasskeyMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("DELETE", `/api/staff/webauthn/credentials/${id}`);
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.message || "Failed"); }
      return res.json();
    },
    onSuccess: () => { refetchPasskeys(); toast({ title: "Passkey removed" }); },
    onError: (e: any) => toast({ title: "Not removed", description: e.message, variant: "destructive" }),
  });

  /*
   * ── Dual-control queue ─────────────────────────────────────────────────────
   *
   * Money-moving actions now answer 202 with an approvalId instead of taking effect,
   * and a second administrator has to approve them. Without this panel the drafts
   * would be invisible and the only observable effect of the control would be that
   * balance adjustments appeared to fail.
   */
  const { data: pendingActions = [], refetch: refetchPendingActions } = useQuery<any[]>({
    queryKey: ["/api/admin/pending-actions"],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/api/admin/pending-actions`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load approvals");
      return res.json();
    },
    // Polled, because the whole point is that somebody else is waiting on you.
    refetchInterval: 30_000,
  });

  const openApprovalCount = pendingActions.filter((a: any) => a.state === "PENDING" && !a.isExpired).length;

  const decideApprovalMutation = useMutation({
    mutationFn: async ({ id, decision, reason }: { id: number; decision: "approve" | "reject"; reason?: string }) => {
      const res = await apiRequest("POST", `/api/admin/pending-actions/${id}/${decision}`, reason ? { reason } : undefined);
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.message || "Failed"); }
      return res.json();
    },
    onSuccess: (_d, vars) => {
      refetchPendingActions();
      toast({
        title: vars.decision === "approve" ? "Approved" : "Rejected",
        description: vars.decision === "approve"
          ? "The administrator who raised it can now carry it out."
          : "The request has been withdrawn.",
      });
    },
    onError: (e: any) => toast({ title: "Not done", description: e.message, variant: "destructive" }),
  });

  /*
   * A 202 is NOT success. Returning it through onSuccess unexamined is how a console
   * ends up telling an operator the customer was credited when the request is in fact
   * sitting in a queue waiting for a colleague.
   */
  const describeDualControl = async (res: Response): Promise<boolean> => {
    if (res.status !== 202) return false;
    const body = await res.json().catch(() => ({} as any));
    refetchPendingActions();
    toast({
      title: "Sent for approval",
      description: body?.message || "A second administrator must approve this before it takes effect.",
    });
    return true;
  };

  const balanceMutation = useMutation({
    mutationFn: async ({ userId, amount, note }: { userId: string; amount: number; note: string }) => {
      const res = await apiRequest("PATCH", `/api/admin/users/${userId}/balance`, { amount, note });
      return { res, awaitingApproval: await describeDualControl(res) };
    },
    onSuccess: ({ awaitingApproval }) => {
      // Clear the form either way: the amount is now recorded on the draft, and leaving
      // it in the box invites a second, duplicate submission.
      if (awaitingApproval) { setBalanceAmount(""); setBalanceNote(""); return; }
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

  /*
   * The Users tab used to jump straight into a specific live-chat room. Chat rooms
   * are no longer the unit of support — cases are — so this opens the Support
   * Center, where the customer's cases can be found by searching their email.
   */
  const openUserSupport = () => navigateToTab("support");

  const [suspendReason, setSuspendReason] = useState("");

  const suspendMutation = useMutation({
    mutationFn: async ({ userId, suspend, reason }: { userId: string; suspend: boolean; reason?: string }) => {
      const res = await apiRequest("PATCH", `/api/admin/users/${userId}/suspend`, { suspend, reason });
      return { awaitingApproval: await describeDualControl(res), suspend };
    },
    onSuccess: ({ awaitingApproval, suspend }) => {
      if (awaitingApproval) return;
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setSuspendReason("");
      toast({ title: suspend ? "Account suspended" : "Account reinstated", description: suspend ? "User has been suspended." : "User can now log in again." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to update suspension.", variant: "destructive" }),
  });

  const [pndReason, setPndReason] = useState("");

  /**
   * Post No Debit.
   *
   * Deliberately a separate control from Suspend rather than a mode of it. Suspension blocks
   * roughly seventy routes including reading a balance and downloading a statement, and it
   * revokes every live session — right for "this account should not be used at all", wrong for
   * an investigation, where the customer still needs to see their own history and still needs
   * to receive their salary.
   *
   * PND stops one thing: money leaving. Wallet debits are refused, the customer's cards are
   * frozen (a funded card spends at any merchant without touching PulsePay), and inbound
   * deposits are held in escrow rather than bounced back to the sender.
   *
   * Lifting requires a second approver; applying does not. `describeDualControl` surfaces that
   * the same way the suspend control does.
   */
  const pndMutation = useMutation({
    mutationFn: async ({ userId, restricted, reason }: { userId: string; restricted: boolean; reason: string }) => {
      const res = await apiRequest("PATCH", `/api/admin/users/${userId}/pnd`, { restricted, reason });
      return { awaitingApproval: await describeDualControl(res), restricted, body: await res.json().catch(() => null) };
    },
    onSuccess: ({ awaitingApproval, restricted, body }) => {
      if (awaitingApproval) return;
      refetchUserDetail();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setPndReason("");
      const cards = body?.cardsAffected ?? 0;
      toast({
        title: restricted ? "Post No Debit applied" : "Post No Debit lifted",
        // Names what actually changed. A bare "done" leaves the officer unsure whether the
        // cards were caught, which is the half that is easy to miss.
        description: restricted
          ? `Outgoing payments blocked, incoming deposits held in escrow${cards ? `, ${cards} card(s) frozen` : ""}. No action needed at 9PSB.`
          : `Outgoing payments restored${cards ? `, ${cards} card(s) unfrozen` : ""}.`,
      });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to update Post No Debit.", variant: "destructive" }),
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

  const freezeCardsMutation = useMutation({
    mutationFn: async ({ userId, reason }: { userId: string; reason: string }) => {
      const res = await apiRequest("POST", `/api/admin/users/${userId}/freeze-cards`, { reason });
      return res.json();
    },
    onSuccess: (body: any) => {
      refetchUserDetail();
      refetchUserCards();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setCardFreezeReason("");
      const awaiting = body?.cardsAwaitingIssuerConfirmation ?? 0;
      toast({
        title: "Cards frozen",
        description: `${body?.cardsFrozen ?? 0} card(s) frozen at the issuer${awaiting ? `, ${awaiting} awaiting issuer confirmation (auto-retry scheduled)` : ""}.`,
      });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to freeze cards.", variant: "destructive" }),
  });

  const unfreezeCardsMutation = useMutation({
    mutationFn: async ({ userId, reason }: { userId: string; reason: string }) => {
      const res = await apiRequest("POST", `/api/admin/users/${userId}/unfreeze-cards`, { reason });
      return res.json();
    },
    onSuccess: (body: any) => {
      refetchUserDetail();
      refetchUserCards();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setCardFreezeReason("");
      toast({
        title: "Cards unfrozen",
        description: `${body?.cardsUnfrozen ?? 0} admin-frozen card(s) unfrozen. Any fraud, PND or device hold was left in place.`,
      });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message || "Failed to unfreeze cards.", variant: "destructive" }),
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

  /*
   * Reveal a customer's masked contact details.
   *
   * The server masks phone numbers and account numbers on every admin read; this is the
   * only way to obtain a full one, it re-checks the administrator's OWN password, and it
   * writes an unmask event naming who looked at whose record. The result is held in memory
   * for this customer only and is never persisted.
   */
  const revealContactMutation = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", `/api/admin/users/${selectedUserId}/reveal-contact`, {
        password: revealPassword,
        reason: revealReason,
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.message || "Could not reveal contact details");
      return body as { userId: string; phone: string | null; accountNumber: string | null };
    },
    onSuccess: (data) => {
      setRevealedContact(data);
      setShowRevealDialog(false);
      setRevealPassword("");
      setRevealReason("");
      toast({
        title: "Contact details revealed",
        description: "This has been recorded against your admin account.",
      });
    },
    onError: (e: any) =>
      toast({ title: "Not revealed", description: e.message, variant: "destructive" }),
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
    // Suspension locks a customer out entirely; it demands the same 8-char audit reason as PND.
    if (suspendReason.trim().length < 8) return;
    setShowSuspendConfirm(true);
  };

  const confirmSuspend = () => {
    setShowSuspendConfirm(false);
    suspendMutation.mutate({ userId: userDetail?.user?.id, suspend: true, reason: suspendReason || undefined });
  };

  // ── Admin Live Chat state ────────────────────────────────────
  /*
   * The acting officer, from the STAFF session — same reason as the role flags above.
   *
   * This was `user?.id`, which is now always empty on the admin origin, and it is passed to the
   * Support Center and the AI Support Centre. Empty meant nothing could match
   * `claimed_by_admin_id`, so the "Mine" badge never appeared on a handoff the reader had claimed
   * themselves — a quiet wrongness rather than an error, which is the kind that survives.
   */
  const adminUserId = staffIdentity.accountId || "";
  const adminName = staffIdentity.fullName || "Admin";

  /*
   * Tab and user navigation. These were interleaved with the removed live-chat
   * client; they belong to the admin shell and are still used by every tab.
   */
  const navigateToTab = (newTab: AdminTab) => {
    window.history.pushState({ adminNav: true, tab: newTab, userId: null, traceTxId: null }, "");
    setHistoryDepth(d => d + 1);
    setTab(newTab);
    setSelectedUserId(null);
    setTraceTxId(null);
    setSearch("");
  };

  const navigateToUser = (userId: string) => {
    window.history.pushState({ adminNav: true, tab: "users", userId, traceTxId: null }, "");
    setHistoryDepth(d => d + 1);
    setSelectedUserId(userId);
    setTraceTxId(null);
    // Drop any revealed details when moving to another customer. Keyed state would make
    // this unnecessary, but clearing it means a revealed value cannot outlive the reason
    // it was revealed for.
    setRevealedContact(null);
  };

  /*
   * Drill into one transaction's forensic trace.
   *
   * A history entry rather than a modal, so the browser Back button leaves the trace instead of
   * leaving the admin console — and so the URL carries `?trace=<id>`, which means an operator
   * can paste the exact transaction under investigation into a support ticket. A colleague
   * opening that link lands on the same evidence rather than on "find transaction 84213".
   */
  const navigateToTrace = (txId: number) => {
    const url = `${window.location.pathname}?trace=${txId}`;
    window.history.pushState({ adminNav: true, tab: "transactions", userId: null, traceTxId: txId }, "", url);
    setHistoryDepth(d => d + 1);
    setTab("transactions");
    setSelectedUserId(null);
    setTraceTxId(txId);
  };

  /*
   * Restore state when the browser goes back.
   *
   * WITHOUT THIS, BACK DID NOTHING. `navigateToTab` and `navigateToUser` have always pushed
   * history entries and `navigateBack` has always called `history.back()`, but no listener
   * existed anywhere in the web app — so the entry popped, wouter saw no path change (every
   * pushState passed the same URL), React state was untouched, and the operator stayed exactly
   * where they were while `historyDepth` climbed forever. The in-console Back button and the
   * hardware/browser Back button were both inert.
   *
   * Reading `event.state` rather than tracking our own stack, because the browser is the only
   * thing that knows where Back actually leads once the operator has used it more than once.
   */
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const state = (event.state ?? null) as
        | { adminNav?: boolean; tab?: AdminTab; userId?: string | null; traceTxId?: number | null }
        | null;
      setRevealedContact(null);
      if (!state?.adminNav) {
        /*
         * The entry that predates the console's own navigation. That was the landing view, so
         * restore it — including depth 0, which is what re-hides the Back button. Guessing
         * `d - 1` here would leave a Back button that goes nowhere.
         */
        setHistoryDepth(0);
        setTab("overview");
        setSelectedUserId(null);
        setTraceTxId(null);
        return;
      }
      setHistoryDepth(d => Math.max(0, d - 1));
      setTab(state.tab ?? "overview");
      setSelectedUserId(state.userId ?? null);
      setTraceTxId(state.traceTxId ?? null);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  /*
   * Open the trace named in the URL on first paint, so `?trace=<id>` is a shareable link into a
   * specific investigation and not just something this page happens to write.
   */
  useEffect(() => {
    const requested = Number(new URLSearchParams(window.location.search).get("trace"));
    if (Number.isInteger(requested) && requested > 0) {
      setTab("transactions");
      setTraceTxId(requested);
    }
  }, []);

  const navigateBack = () => {
    if (historyDepth > 0) window.history.back();
  };

  const canGoBack = historyDepth > 0;

  /*
   * The admin live-chat client lived here: a WebSocket hook, room list, message
   * state, typing indicators, unread counters and the send handler, all feeding
   * the Live Chat panel. Support is case-based now — the Support Center reads and
   * writes through the ticket API — so none of it had a consumer left.
   */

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

  /*
   * Badge count for Limit Upgrade Requests.
   *
   * Polled here rather than only inside the panel so the number is visible from any tab — a
   * queue whose count only appears once you open it is a queue nobody knows is waiting. Shares
   * the query key with the panel, so opening the tab costs no extra request.
   */
  const { data: pendingLimitUpgrades = [] } = useQuery<any[]>({
    queryKey: ["/api/admin/limit-upgrade-requests"],
    refetchInterval: tab === "limit-upgrades" ? 15000 : 60000,
  });

  /*
   * Badge count for Personal Detail Requests.
   *
   * The same reasoning as the limit-upgrade badge above, and it was learned the hard way: this queue
   * had no count and no sidebar entry, because it rendered inside KYC Review. A customer asked for a
   * name change and it was reported as "not showing in the admin panel" - the request was there, on a
   * screen nobody had a reason to open.
   *
   * Gated on the role that can actually read it. The route is compliance-only, so polling it as a
   * support admin would be a 401 on every tab in the console.
   */
  const { data: profileChangeSummary } = useQuery<{ requests: any[]; count: number }>({
    queryKey: ["/api/admin/profile-change-requests"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/profile-change-requests")).json(),
    enabled: isSuperAdmin || isComplianceAdmin,
    refetchInterval: tab === "profile-changes" ? 15000 : 60000,
  });
  const profileChangeCount = profileChangeSummary?.count;

  /*
   * Badge count for Bill Reconciliation.
   *
   * Super-admin only, matching the route: every row is money that may be owed in one direction or the
   * other, with the amount and direction spelled out.
   *
   * The badge counts BOTH lists. A row awaiting reconciliation is not yet a known loss, but it is a
   * customer's payment being held - and the whole reason this screen exists is that those rows used
   * to be resolved automatically with the customer's money. A badge that counted only confirmed
   * discrepancies would show zero on the day the change shipped.
   */
  const { data: billReconSummary } = useQuery<{
    awaitingReconciliation?: { count?: number };
    exceptions?: { counts?: Record<string, number> };
  }>({
    queryKey: ["/api/admin/diag/bill-reconciliation"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/diag/bill-reconciliation")).json(),
    enabled: isSuperAdmin,
    refetchInterval: tab === "bill-reconciliation" ? 15000 : 60000,
  });
  const billReconCount =
    (billReconSummary?.awaitingReconciliation?.count ?? 0) +
    (billReconSummary?.exceptions?.counts?.TOTAL ?? 0);

  /* Badge count for the Support Center tab: open cases across every source. */
  const { data: supportQueueSummary } = useQuery<{ counts?: { open?: number } }>({
    queryKey: ["/api/admin/support/tickets", "counts"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/support/tickets?filter=open&limit=1");
      return res.json();
    },
    refetchInterval: 30000,
  });
  const supportOpenCount = supportQueueSummary?.counts?.open;

  /*
   * Badge count for the AI Support Centre tab: customers waiting to speak to a person.
   *
   * Polled from the nav rather than only inside the panel, because somebody waiting to talk to
   * a human needs to be visible to an operator who is looking at a different tab. A queue you
   * have to open to discover is a queue people wait in.
   */
  const { data: handoffSummary } = useQuery<{ counts?: Record<string, number> }>({
    queryKey: ["/api/admin/support/handoffs", "counts"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/support/handoffs?status=WAITING");
      return res.json();
    },
    refetchInterval: 30000,
  });
  const handoffWaitingCount = handoffSummary?.counts?.WAITING || undefined;

  const tabs: { key: AdminTab; label: string; icon: any; count?: number }[] = [
    { key: "overview", label: "Overview", icon: LayoutDashboard },
    { key: "users", label: "Users", icon: Users, count: stats?.totalUsers },
    /*
     * A separate desk, not a sub-view of Users.
     *
     * Restricting a customer and browsing customers are different jobs done with different
     * intent, and they were the same screen. Keyed by account number because that is what a
     * customer reads out on the phone.
     */
    /*
     * Customer 360 — find a customer by any identifier (never a card number) and see the
     * whole record: KYC, wallet, cards, transactions, cases, fraud and security. This is
     * the read surface; Account Controls below is where a record is acted on.
     */
    { key: "customer-360", label: "Customer 360", icon: User },
    { key: "customer-controls", label: "Account Controls", icon: SlidersHorizontal },
    ...(isSuperAdmin ? [{ key: "admin-members" as const, label: "Admin Members", icon: Crown, count: adminUsers.length }] : []),
    { key: "transactions", label: "Transactions", icon: ArrowLeftRight, count: stats?.totalTransactions },
    /*
     * Bill Reconciliation. Super-admin only, matching its route.
     *
     * This tab is the precondition for the bill reconcilers no longer auto-refunding an unconfirmed
     * vend. That auto-refund was wrong, but it did leave no unresolved rows; without a screen, removing
     * it would trade a silent wrong answer for a silent absence of one.
     */
    ...(isSuperAdmin
      ? [{ key: "bill-reconciliation" as const, label: "Bill Reconciliation", icon: ScaleIcon, count: billReconCount || undefined }]
      : []),
    { key: "kyc", label: "KYC Review", icon: ShieldCheck, count: pendingKyc.length || undefined },
    /*
     * Its own tab, having previously been a section at the bottom of KYC Review.
     *
     * The old arrangement had a real argument behind it: approving a change to the name on a bank
     * account is the same job as reading somebody's identity documents, done by the same reviewer
     * under the same role, so one place for identity work seemed better than two queues to remember.
     *
     * That argument was falsified by use. A customer submitted a name change and reported it as
     * missing from the admin panel. It was not missing - it was on a screen with no entry in the
     * sidebar, no badge, and no reason for anyone to open it that day. A queue that is only reachable
     * by knowing where it is buried is one nobody works, and the cost of being wrong here is a
     * customer waiting indefinitely for a correction to their own name.
     */
    ...(isSuperAdmin || isComplianceAdmin
      ? [{ key: "profile-changes" as const, label: "Personal Detail Requests", icon: UserCog, count: profileChangeCount || undefined }]
      : []),
    /*
     * Its own tab rather than a section of KYC Review.
     *
     * The two look similar — both read a document and decide — but they are different jobs with
     * different consequences. KYC Review grants a tier against a published limit table; this
     * grants ONE customer a ceiling nobody else has. Burying it under another queue's heading
     * would make the larger of the two decisions the less visible one.
     */
    { key: "limit-upgrades", label: "Limit Upgrade Requests", icon: TrendingUp, count: pendingLimitUpgrades.length || undefined },
    { key: "support", label: "Support Center", icon: HeadphonesIcon, count: supportOpenCount },
    /*
     * A separate tab from Support Center, on purpose. A case is a record somebody follows; a
     * handoff is a live conversation waiting for a person. They were beginning to blur, and
     * one queue holding both meant a complaint and a request to talk looked identical while
     * needing completely different responses.
     */
    { key: "support-ai", label: "AI Support Centre", icon: Bot, count: handoffWaitingCount },
    ...(isSuperAdmin ? [{ key: "controls" as const, label: "Kill Switches", icon: SlidersHorizontal }] : []),
    /*
     * ── THREE CARD SCREENS, NOT ONE ─────────────────────────────────────────────
     *
     * This was a single `cards` tab holding seven unrelated things: the stuck-withdrawal queue,
     * inbound funding reconciliation, the per-customer support desk, balance-drift reconciliation,
     * the FX rate, card pricing and declined transactions. Reported as everything being "stack
     * inside there which does not make sense and may look uncomfortable for staff" — correctly. An
     * agent answering a call about one charge had to scroll past two reconciliation tables and a
     * rate editor to reach the only panel they wanted.
     *
     * They are split by JOB, because different people do them:
     *   Card Support    — one customer, one charge. Support/card admins.
     *   Card Operations — the queues where money is currently in neither place. Card admins.
     *   Card Settings   — FX rate, pricing, declined-transaction diagnostics. Super admin only,
     *                     matching the server gating on those routes.
     *
     * The label used to switch between "Card Settings" and "Card Support" depending on the role,
     * which was a hint that one tab was doing two jobs.
     *
     * ── AND IT FIXES A REAL BUG ─────────────────────────────────────────────────
     *
     * The tab was offered to `isCardAdmin`, labelled "Card Support" — and its entire body was
     * wrapped in `tab === "cards" && isSuperAdmin`. So a card admin clicked "Card Support" and got
     * a blank page. The support desk was invisible to precisely the staff it was built for.
     */
    ...(isSuperAdmin || isCardAdmin
      ? [
          { key: "cards-support" as const, label: "Card Support", icon: CreditCard },
          { key: "cards-ops" as const, label: "Card Operations", icon: CreditCard },
        ]
      : []),
    ...(isSuperAdmin ? [{ key: "cards-settings" as const, label: "Card Settings", icon: SlidersHorizontal }] : []),
    { key: "banners", label: "Banners", icon: Megaphone },
    { key: "brands", label: "Brand Logos", icon: ImageIcon },
    { key: "notifications", label: "Notifications", icon: Bell },
    /* Super-admin only, matching the server: every /api/admin/email-broadcasts route is
       super-admin gated, so offering the tab to anyone else would render a screen whose every
       request 404s. See the gating note on those routes. */
    ...(isSuperAdmin ? [{ key: "email-broadcast" as const, label: "Email Broadcast", icon: Mail }] : []),
    /*
     * ── The Email module ──────────────────────────────────────────────────────
     *
     * Gated to match the SERVER, tab by tab, because a nav item visible to a role the API refuses
     * renders a screen whose every request 404s — which reads as a broken console rather than as a
     * permission boundary.
     *
     *   Compose / Campaigns / Audiences / Subscribers → email.campaigns.send / .read,
     *     held only by super_admin, so these are super-admin only here.
     *   Inbound Log → email.inbound.read, which SUPPORT also holds. So a support admin sees that one
     *     screen and none of the others, which is the separation the permissions express: reading what
     *     a customer sent must not imply the ability to mail the entire user base.
     */
    ...(isSuperAdmin
      ? [
          { key: "bill-catalogue" as const, label: "Bill catalogue", icon: Layers },
          { key: "email-compose" as const, label: "Compose", icon: Send },
          { key: "email-campaigns" as const, label: "Campaigns", icon: BarChart3 },
          { key: "email-audiences" as const, label: "Audiences", icon: Users },
          { key: "email-subscribers" as const, label: "Subscribers", icon: UserCheck },
        ]
      : []),
    ...(isSuperAdmin || isSupportAdmin
      ? [{ key: "email-inbound" as const, label: "Inbound Log", icon: Inbox }]
      : []),
    { key: "audit", label: "Audit Log", icon: ClipboardList },
    { key: "revenue", label: "Revenue", icon: BarChart3 },
    /* Bill margins. Was buried inside "Brand Logos" under System, which is why it
       was reported as missing — see components/admin/BillerPricingPanel.tsx. */
    { key: "biller-pricing", label: "Biller Pricing", icon: Percent },
    ...(isSuperAdmin
      ? [{
          key: "security" as const,
          label: "Security",
          icon: ShieldCheck,
          // Unacknowledged high/critical only. See the summary endpoint for why `low` is
          // excluded: a badge that is permanently on is a badge nobody reads.
          count: securitySummary?.needsAttention || undefined,
        }]
      : []),
    ...(isSuperAdmin ? [{ key: "audit-log" as const, label: "Audit Trail", icon: Clock }] : []),
    // Super-admin only: the gender probe talks to the provider and the credential
    // generator produces a secret. Neither belongs on a general admin's screen.
    ...(isSuperAdmin ? [{ key: "psb-integration" as const, label: "9PSB Integration", icon: Link2 }] : []),
    /*
     * Visible to every admin, not only to those who can approve. The person who
     * raised a draft needs to see that it is still waiting, or they will assume the
     * console is broken and try again.
     */
    { key: "approvals", label: "Approvals", icon: ShieldCheck, count: openApprovalCount || undefined },
    ...(isSuperAdmin ? [{ key: "pricing" as const, label: "Pricing & Referrals", icon: DollarSign }] : []),
    // Referral payouts move real money, so the queue is visible to any admin but
    // the Approve/Reject actions are finance-admin-gated on the server.
    { key: "referrals", label: "Referrals", icon: Gift, count: referralSummary?.counts?.earned || undefined },
    ...(isSuperAdmin || isComplianceAdmin ? [{ key: "compliance" as const, label: "Compliance", icon: ShieldAlert }] : []),
    /*
     * The fraud queue, with the outstanding count on the tab.
     *
     * The badge is the point: the engine can BLOCK a payment, and until this existed there
     * was no screen on which that appeared. An operator has to be able to see that somebody
     * is waiting without going looking for it.
     */
    ...(isSuperAdmin || isComplianceAdmin
      ? [{ key: "fraud" as const, label: "Fraud", icon: ShieldAlert, count: fraudSummary?.totals?.awaitingReview }]
      : []),
    ...(isSuperAdmin || isComplianceAdmin
      ? [{ key: "risk" as const, label: "Risk", icon: TrendingUp, count: riskSummary?.openUnusual || undefined }]
      : []),
    ...(isSuperAdmin ? [{ key: "tx-monitor" as const, label: "TX Monitoring", icon: Activity }] : []),
    ...(isSuperAdmin ? [{ key: "doc-vault" as const, label: "Document Vault", icon: Database }] : []),
    ...(isSuperAdmin ? [{ key: "str-report" as const, label: "STR Reports", icon: AlertOctagon }] : []),
  ];

  // Grouped navigation for sidebar display
  /*
   * Resolve the typed account number to a customer, then let the existing detail query do
   * the rest.
   *
   * Two steps rather than one endpoint returning everything: `/customers/by-account` gives
   * back only an id, and `/users/:id/details` is the already-audited read that every other
   * part of this console uses. A second endpoint returning its own copy of a customer would
   * be a second place for the masking rules to be got wrong.
   *
   * `retry: false` because the two failures here are "not ten digits" and "no such
   * account", and retrying either just delays telling the agent.
   */
  const lookupQuery = useQuery<{ userId: string }>({
    queryKey: ["/api/admin/customers/by-account", lookupSubmitted],
    queryFn: async () => {
      const r = await fetch(
        `${API_BASE}/api/admin/customers/by-account?accountNumber=${encodeURIComponent(lookupSubmitted)}`,
        { credentials: "include" },
      );
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body?.message || "Could not look up that account number.");
      return body;
    },
    enabled: lookupSubmitted.length === 10,
    retry: false,
  });

  /*
   * Point the shared detail query at whoever was resolved.
   *
   * Written into `selectedUserId` rather than held separately so the desk and the directory
   * drive the SAME record — which is what makes one set of controls correct for both.
   */
  const resolvedLookupUserId = lookupQuery.data?.userId;
  useEffect(() => {
    if (resolvedLookupUserId) setSelectedUserId(resolvedLookupUserId);
  }, [resolvedLookupUserId]);

  const submitLookup = () => {
    const digits = lookupAccount.replace(/\D/g, "");
    if (digits.length !== 10) return;
    // Clear any previously opened customer first, so a failed lookup cannot leave the
    // previous customer's controls on screen under a new account number.
    setSelectedUserId(null);
    setLookupSubmitted(digits);
  };

  /*
   * The customer record. One renderer, two places it is reached from.
   *
   * `withControls` is the whole point: the Users directory shows the record, the Account
   * Controls desk shows the record AND the actions. Rendering the record twice — once per
   * tab — would mean two copies of the masking, the reveal step-up and the super-admin
   * guards, and the copy that forgot one would be the bug.
   */
  const renderCustomerDetail = (withControls: boolean) => {
    /*
     * Guarded here rather than at each call site. Both callers already check, but this
     * function reads `userDetail.user` about forty times and a null slipping through would
     * blank the whole console rather than the one card.
     */
    if (!userDetail) return null;
    return (
                    <div className={withControls ? "space-y-4" : "grid grid-cols-1 lg:grid-cols-3 gap-4"}>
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
                          {/*
                            The phone arrives already masked from the server — this is not a
                            client-side mask, which would be theatre. Revealing it is an
                            explicit action that re-checks this admin's own password and is
                            recorded as an unmask event against the customer's record.
                          */}
                          {(userDetail.user as any)?.phone && (
                            <p className="text-xs text-muted-foreground" data-testid="text-customer-phone">
                              {revealedContact?.userId === selectedUserId && revealedContact.phone
                                ? revealedContact.phone
                                : (userDetail.user as any).phone}
                            </p>
                          )}
                          {revealedContact?.userId === selectedUserId ? (
                            <p className="text-micro text-warning mt-1">
                              Full details shown. This was recorded against your account.
                            </p>
                          ) : (
                            <button
                              type="button"
                              onClick={() => { setRevealPassword(""); setShowRevealDialog(true); }}
                              className="text-micro text-primary mt-1 underline"
                              data-testid="button-reveal-contact"
                            >
                              Reveal full contact details
                            </button>
                          )}
                        </div>

                        {/*
                          Reveal masked contact details — mounted here, beside its trigger, so it
                          works from every place this record renders (Users, Customer 360 and the
                          Account Controls desk). It previously lived only in the Users tab body, so
                          the button did nothing on the other two screens.

                          A step-up, not a mere confirmation: the phone and account number are masked
                          by the SERVER on every admin read, and this asks for the administrator's own
                          password because the session is the thing most likely to be lying.
                        */}
                        <AlertDialog open={showRevealDialog} onOpenChange={(open) => { if (!open) { setShowRevealDialog(false); setRevealPassword(""); } }}>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>Reveal full contact details?</AlertDialogTitle>
                              <AlertDialogDescription>
                                This customer's phone number and account number are masked by default.
                                Revealing them is recorded against your admin account, with the time and
                                your IP address. Enter your own password to continue.
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <div className="space-y-3">
                              <Input
                                type="password"
                                autoComplete="current-password"
                                placeholder="Your admin password"
                                value={revealPassword}
                                onChange={(e) => setRevealPassword(e.target.value)}
                                data-testid="input-reveal-password"
                              />
                              <Input
                                placeholder="Reason (optional, e.g. case #1234)"
                                value={revealReason}
                                onChange={(e) => setRevealReason(e.target.value)}
                                data-testid="input-reveal-reason"
                              />
                            </div>
                            <div className="flex gap-3 justify-end">
                              <AlertDialogCancel asChild>
                                <Button variant="outline" size="sm">Cancel</Button>
                              </AlertDialogCancel>
                              <Button
                                size="sm"
                                disabled={!revealPassword || revealContactMutation.isPending}
                                onClick={() => revealContactMutation.mutate()}
                                data-testid="button-confirm-reveal"
                              >
                                {revealContactMutation.isPending ? "Checking…" : "Reveal"}
                              </Button>
                            </div>
                          </AlertDialogContent>
                        </AlertDialog>

                        {/* The shared confirm gate for this desk's direct actions. */}
                        <ConfirmDialog
                          open={deskConfirm !== null}
                          onOpenChange={(open) => { if (!open) setDeskConfirm(null); }}
                          title={deskConfirm?.title ?? ""}
                          description={deskConfirm?.description ?? ""}
                          confirmLabel={deskConfirm?.confirmLabel ?? "Confirm"}
                          tone={deskConfirm?.tone ?? "default"}
                          onConfirm={() => { deskConfirm?.run(); setDeskConfirm(null); }}
                        />

                        {/* Control-desk tab bar — one class of action per surface. */}
                        {withControls && (
                          <div className="border-t border-border/50 pt-3">
                            <div className="flex flex-wrap gap-1" role="tablist" aria-label="Customer record sections">
                              {([
                                { id: "profile-kyc", label: "Profile & KYC" },
                                { id: "financial", label: "Financial Operations" },
                                { id: "security", label: "Security & Restrictions" },
                                { id: "features", label: "Feature Access" },
                              ] as const).map((t) => (
                                <button
                                  key={t.id}
                                  role="tab"
                                  aria-selected={custTab === t.id}
                                  onClick={() => setCustTab(t.id)}
                                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${custTab === t.id ? "bg-primary-fill text-primary-foreground" : "bg-muted hover:bg-muted/80 text-foreground"}`}
                                  data-testid={`cust-tab-${t.id}`}
                                >
                                  {t.label}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {/*
                          Everything that CHANGES the customer lives behind `withControls`.

                          The Users tab is a directory — somewhere to find a customer and read their
                          record. It is not somewhere to restrict one. Mixing the two meant the most
                          destructive controls in the console sat one click from a browse, on the screen
                          an admin opens most often and with the least intent.

                          So the same record renders in both places and only the Account Controls desk
                          renders the actions. One implementation, because two would drift and the
                          laxer one would win.
                        */}
                        {withControls && (
                          <>
                          {/* Name edit permission — admin grants user the ability to update their own name */}
                          {custTab === "profile-kyc" && userDetail.user?.id !== SUPER_ADMIN_ID && (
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
                                    onClick={() => askConfirm({
                                      title: "Revoke name-edit permission?",
                                      description: "The customer will no longer be able to change their own name until you grant it again.",
                                      confirmLabel: "Revoke",
                                      tone: "destructive",
                                      run: () => unlockNameEditMutation.mutate({ userId: userDetail.user.id, allow: false }),
                                    })}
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
                                  onClick={() => askConfirm({
                                    title: "Allow name edit?",
                                    description: "The customer will be able to change their name once. The permission auto-revokes after they save.",
                                    confirmLabel: "Allow",
                                    run: () => unlockNameEditMutation.mutate({ userId: userDetail.user.id, allow: true }),
                                  })}
                                  disabled={unlockNameEditMutation.isPending}
                                  data-testid="admin-unlock-name-edit"
                                >
                                  {unlockNameEditMutation.isPending ? "Granting..." : "🔓 Allow Name Edit"}
                                </Button>
                              )}
                            </div>
                          )}

                          {custTab === "financial" && userDetail.wallet && (
                            <div className="border-t border-border/50 pt-4 space-y-3">
                              <div>
                                <p className="text-xs text-muted-foreground">Wallet Balance</p>
                                <p className="text-2xl font-bold" data-testid="admin-wallet-balance">{nairaExact(userDetail.wallet.balance)}</p>
                              </div>
                              <div className="space-y-2">
                                {/*
                                  The shared amount field — see components/CurrencyInput.tsx.

                                  The highest-consequence amount input in the product: it credits
                                  or debits a real customer's wallet, and it sat directly beneath
                                  that customer's balance rendered WITH separators while the field
                                  itself could not show them, because `type="number"` blanks any
                                  value containing a comma. An operator reading "₦1,250,000.00"
                                  above and typing `125000` below had nothing in the field to help
                                  them notice the missing zero.

                                  The words preview matters more here than anywhere: it is the only
                                  thing on the panel that states the amount in a form a wrong digit
                                  cannot hide in.
                                */}
                                <CurrencyInput
                                  placeholder="Enter amount"
                                  value={balanceAmount}
                                  onChangeValue={setBalanceAmount}
                                  className="text-sm"
                                  aria-label={`Amount to ${balanceMode} in naira`}
                                  data-testid="admin-balance-input"
                                />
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
                                {/*
                                  Narrative is mandatory, not a fallback. A manual credit or debit
                                  is the one wallet movement with no upstream transaction to explain
                                  it, so the reason an operator types here is the entire audit trail.
                                  Gated at 3+ chars and surfaced again in the confirm step.
                                */}
                                <Input placeholder="Narrative / audit reason (required)" value={balanceNote} onChange={(e) => setBalanceNote(e.target.value)} className="text-sm" data-testid="admin-balance-note" />
                                <Button onClick={handleBalanceSubmit} disabled={!(balanceAmount && parseFloat(balanceAmount) > 0) || balanceNote.trim().length < 3 || balanceMutation.isPending} className="w-full" data-testid="admin-balance-submit">{balanceMutation.isPending ? "Updating..." : `${balanceMode === "credit" ? "Credit" : "Debit"} Wallet`}</Button>
                                {balanceNote.trim().length < 3 && (balanceAmount && parseFloat(balanceAmount) > 0) ? (
                                  <p className="text-micro text-muted-foreground">A narrative is required before you can continue.</p>
                                ) : null}
                              </div>
                            </div>
                          )}

                          {/*
                            Balance Confirmation Dialog.

                            The second step states the arithmetic the operator is about to commit:
                            the balance it starts from, the signed adjustment, and the balance it
                            lands on — each in full kobo precision so a mistyped figure shows up as
                            an implausible result rather than hiding behind an abbreviation. The
                            narrative captured in the form is echoed back as the audit reason.
                          */}
                          <AlertDialog open={showBalanceConfirm} onOpenChange={setShowBalanceConfirm}>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>Confirm {balanceMode === "credit" ? "Credit" : "Debit"}</AlertDialogTitle>
                                <AlertDialogDescription>
                                  Review the adjustment below. This moves real money and is recorded against your account.
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              {(() => {
                                const source = parseFloat(userDetail?.wallet?.balance ?? "0") || 0;
                                const amt = parseFloat(balanceAmount) || 0;
                                const signed = balanceMode === "credit" ? amt : -amt;
                                const next = source + signed;
                                return (
                                  <div className="space-y-2 rounded-lg bg-muted/50 p-3 text-sm" data-testid="balance-confirm-breakdown">
                                    <div className="flex items-center justify-between">
                                      <span className="text-muted-foreground">Current balance</span>
                                      <span className="font-mono">{nairaExact(source)}</span>
                                    </div>
                                    <div className="flex items-center justify-between">
                                      <span className="text-muted-foreground">{balanceMode === "credit" ? "Credit" : "Debit"}</span>
                                      <span className={`font-mono font-semibold ${balanceMode === "credit" ? "text-emerald-600" : "text-destructive"}`}>
                                        {balanceMode === "credit" ? "+" : "−"}{nairaExact(amt)}
                                      </span>
                                    </div>
                                    <div className="flex items-center justify-between border-t border-border/60 pt-2">
                                      <span className="font-semibold text-foreground">New balance</span>
                                      <span className="font-mono font-bold" data-testid="balance-confirm-new">{nairaExact(next)}</span>
                                    </div>
                                    {balanceMode === "debit" && next < 0 && (
                                      <p className="text-micro text-destructive">This would overdraw the wallet below zero.</p>
                                    )}
                                    <div className="border-t border-border/60 pt-2">
                                      <p className="text-micro font-semibold text-muted-foreground uppercase tracking-wide">Audit reason</p>
                                      <p className="text-xs text-foreground">{balanceNote.trim() || (balanceMode === "credit" ? creditType : "System Adjustment")}</p>
                                    </div>
                                  </div>
                                );
                              })()}
                              <div className="flex gap-3 justify-end">
                                <AlertDialogCancel asChild>
                                  <Button variant="outline" size="sm">Cancel</Button>
                                </AlertDialogCancel>
                                <AlertDialogAction asChild>
                                  <Button size="sm" variant={balanceMode === "debit" ? "destructive" : "default"} onClick={confirmBalanceUpdate} data-testid="balance-confirm-action">Confirm {balanceMode === "credit" ? "Credit" : "Debit"}</Button>
                                </AlertDialogAction>
                              </div>
                            </AlertDialogContent>
                          </AlertDialog>

                          {custTab === "security" && userDetail.user?.id !== SUPER_ADMIN_ID && (
                            <div className="border-t border-border/50 pt-4">
                              {!userDetail.user?.isSuspended ? (
                                <div className="space-y-2">
                                  <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Suspend Account</p>
                                  <Input placeholder="Audit reason (required, min 8 chars)..." value={suspendReason} onChange={(e) => setSuspendReason(e.target.value)} className="text-sm" data-testid="admin-suspend-reason" />
                                  <Button variant="destructive" size="sm" className="w-full" onClick={handleSuspendClick} disabled={suspendReason.trim().length < 8 || suspendMutation.isPending} data-testid="admin-suspend-btn"><Ban className="w-3.5 h-3.5 mr-1" /> {suspendMutation.isPending ? "Suspending..." : "Suspend"}</Button>
                                </div>
                              ) : (
                                <Button size="sm" className="w-full" onClick={() => askConfirm({
                                  title: "Reinstate this account?",
                                  description: "The customer will be able to sign in and transact again.",
                                  confirmLabel: "Reinstate",
                                  run: () => suspendMutation.mutate({ userId: userDetail.user.id, suspend: false }),
                                })} disabled={suspendMutation.isPending} data-testid="admin-unsuspend-btn"><Undo2 className="w-3.5 h-3.5 mr-1" /> {suspendMutation.isPending ? "Reinstating..." : "Reinstate"}</Button>
                              )}

                              {/*
                                Post No Debit — the proportionate control next to the blunt one.
                                Money in, no money out: wallet debits refused, cards frozen,
                                inbound deposits held in escrow instead of bounced.
                              */}
                              <div className="mt-4 pt-4 border-t border-border/50 space-y-2">
                                {!userDetail.user?.pndRestrictedAt ? (
                                  <>
                                    <p className="text-xs text-muted-foreground leading-relaxed">
                                      <strong className="text-foreground">Post No Debit</strong> — blocks all outgoing
                                      payments and freezes cards. Deposits still arrive but are held in escrow. The
                                      customer keeps access to their balance and history.
                                    </p>
                                    <Input
                                      placeholder="Reason (required, min 8 chars)..."
                                      value={pndReason}
                                      onChange={(e) => setPndReason(e.target.value)}
                                      className="text-sm"
                                      data-testid="admin-pnd-reason"
                                    />
                                    <Button
                                      variant="destructive"
                                      size="sm"
                                      className="w-full"
                                      onClick={() => askConfirm({
                                        title: "Apply Post No Debit?",
                                        description: (
                                          <>
                                            This blocks every outgoing payment and freezes the customer's cards immediately. Deposits still arrive but are held in escrow.
                                            <span className="mt-2 block rounded bg-muted/60 p-2 text-xs"><strong>Reason:</strong> {pndReason}</span>
                                          </>
                                        ),
                                        confirmLabel: "Apply PND",
                                        tone: "destructive",
                                        run: () => pndMutation.mutate({ userId: userDetail.user.id, restricted: true, reason: pndReason }),
                                      })}
                                      disabled={pndReason.trim().length < 8 || pndMutation.isPending}
                                      data-testid="admin-pnd-apply-btn"
                                    >
                                      <Lock className="w-3.5 h-3.5 mr-1" />
                                      {pndMutation.isPending ? "Applying..." : "PND / Restrict Account"}
                                    </Button>
                                  </>
                                ) : (
                                  <>
                                    <div className="rounded-lg bg-destructive/10 border border-destructive/30 p-3">
                                      <p className="text-xs font-semibold text-destructive mb-1">Under Post No Debit</p>
                                      <p className="text-xs text-muted-foreground">
                                        Since {new Date(userDetail.user.pndRestrictedAt).toLocaleString()}
                                        {userDetail.user?.pndReason ? ` — ${userDetail.user.pndReason}` : ""}
                                      </p>
                                    </div>
                                    <Input
                                      placeholder="Why is it being lifted? (min 8 chars)..."
                                      value={pndReason}
                                      onChange={(e) => setPndReason(e.target.value)}
                                      className="text-sm"
                                      data-testid="admin-pnd-lift-reason"
                                    />
                                    <Button
                                      size="sm"
                                      className="w-full"
                                      onClick={() => askConfirm({
                                        title: "Lift Post No Debit?",
                                        description: (
                                          <>
                                            Outgoing payments and cards will be restored for this customer. This requires approval from a second compliance admin.
                                            <span className="mt-2 block rounded bg-muted/60 p-2 text-xs"><strong>Reason:</strong> {pndReason}</span>
                                          </>
                                        ),
                                        confirmLabel: "Lift PND",
                                        run: () => pndMutation.mutate({ userId: userDetail.user.id, restricted: false, reason: pndReason }),
                                      })}
                                      disabled={pndReason.trim().length < 8 || pndMutation.isPending}
                                      data-testid="admin-pnd-lift-btn"
                                    >
                                      <Undo2 className="w-3.5 h-3.5 mr-1" />
                                      {pndMutation.isPending ? "Lifting..." : "Lift Post No Debit"}
                                    </Button>
                                    {/*
                                      Stated up front rather than discovered on click. Lifting needs a
                                      second approver; applying does not, because applying protects.
                                    */}
                                    <p className="text-[11px] text-muted-foreground">
                                      Lifting requires approval from a second compliance admin.
                                    </p>
                                  </>
                                )}
                              </div>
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
                          {custTab === "security" && userDetail.user?.id !== SUPER_ADMIN_ID && (
                            <div className="border-t border-border/50 pt-4 space-y-2">
                              <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">PIN Management</p>
                              {userDetail.user?.hasPin ? (
                                <p className="text-xs text-muted-foreground">Transfer PIN is set. Force reset to make the user create a new one.</p>
                              ) : (
                                <p className="text-xs text-amber-600 dark:text-amber-400">⚠ User has no Transfer PIN set.</p>
                              )}
                              <Button size="sm" variant="outline" className="w-full border-blue-300 text-blue-700 hover:bg-blue-50 dark:text-blue-400 dark:border-blue-700 dark:hover:bg-blue-950/30" onClick={() => askConfirm({
                                title: "Reset transaction PIN?",
                                description: "The customer's current transfer PIN is cleared and they must set a new one before their next transaction.",
                                confirmLabel: "Reset PIN",
                                tone: "destructive",
                                run: () => triggerPinResetMutation.mutate({ userId: userDetail.user.id }),
                              })} disabled={triggerPinResetMutation.isPending} data-testid="admin-trigger-pin-reset-btn">
                                <KeyRound className="w-3.5 h-3.5 mr-1" /> {triggerPinResetMutation.isPending ? "Resetting..." : "Reset Transaction PIN"}
                              </Button>
                            </div>
                          )}

                          {/* Security Locks — PIN lockout and login block */}
                          {custTab === "security" && userDetail.user?.id !== SUPER_ADMIN_ID && (userDetail.user?.isManuallyLocked || (userDetail.user?.accountLockedUntil && new Date(userDetail.user.accountLockedUntil) > new Date()) || userDetail.user?.isLoginBlocked) && (
                            <div className="border-t border-border/50 pt-4 space-y-2">
                              <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Security Locks</p>
                              {(userDetail.user?.isManuallyLocked || (userDetail.user?.accountLockedUntil && new Date(userDetail.user.accountLockedUntil) > new Date())) && (
                                <Button size="sm" variant="outline" className="w-full border-orange-300 text-orange-700 hover:bg-orange-50 dark:text-orange-400 dark:border-orange-700 dark:hover:bg-orange-950/30" onClick={() => askConfirm({
                                  title: "Unlock account (PIN)?",
                                  description: "Clears the PIN lockout so the customer can attempt their transaction PIN again.",
                                  confirmLabel: "Unlock",
                                  run: () => unblockMutation.mutate({ userId: userDetail.user.id }),
                                })} disabled={unblockMutation.isPending} data-testid="admin-unblock-btn">
                                  <ShieldCheck className="w-3.5 h-3.5 mr-1" /> {unblockMutation.isPending ? "Unlocking..." : "Unlock Account (PIN)"}
                                </Button>
                              )}
                              {userDetail.user?.isLoginBlocked && (
                                <Button size="sm" variant="outline" className="w-full border-orange-300 text-orange-700 hover:bg-orange-50 dark:text-orange-400 dark:border-orange-700 dark:hover:bg-orange-950/30" onClick={() => askConfirm({
                                  title: "Unlock login?",
                                  description: "Clears the login block so the customer can sign in again.",
                                  confirmLabel: "Unlock",
                                  run: () => unlockLoginMutation.mutate({ userId: userDetail.user.id }),
                                })} disabled={unlockLoginMutation.isPending} data-testid="admin-unlock-login-btn">
                                  <RotateCcw className="w-3.5 h-3.5 mr-1" /> {unlockLoginMutation.isPending ? "Unlocking..." : "Unlock Login"}
                                </Button>
                              )}
                            </div>
                          )}

                          {/* CBN Device Binding Override */}
                          {custTab === "security" && userDetail.user?.id !== SUPER_ADMIN_ID && (userDetail.user?.boundDeviceId || userDetail.user?.accountState === "PENDING_REACTIVATION") && (
                            <div className="border-t border-border/50 pt-4 space-y-2">
                              <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Device Binding (CBN)</p>
                              {userDetail.user?.accountState === "PENDING_REACTIVATION" ? (
                                <div className="px-3 py-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg">
                                  <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">⚠ Pending Reactivation</p>
                                  <p className="text-xs text-amber-600 dark:text-amber-500 mt-0.5">User will complete enhanced MFA on next login. A {CBN_REACTIVATION_DAILY_LIMIT_LABEL}/day limit applies for {CBN_REACTIVATION_HOURS} h after re-binding.</p>
                                </div>
                              ) : (
                                <p className="text-xs text-muted-foreground">Account is locked to a registered device. Clear to allow the user to bind a new device.</p>
                              )}
                              {userDetail.user?.reactivationLimitUntil && new Date(userDetail.user.reactivationLimitUntil) > new Date() && (
                                <div className="px-3 py-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg">
                                  <p className="text-xs font-semibold text-blue-700 dark:text-blue-400">⏱ CBN {CBN_REACTIVATION_HOURS} h Limit Active</p>
                                  <p className="text-xs text-blue-600 dark:text-blue-500 mt-0.5">{CBN_REACTIVATION_DAILY_LIMIT_LABEL}/day cap expires {new Date(userDetail.user.reactivationLimitUntil).toLocaleString("en-NG")}</p>
                                </div>
                              )}
                              <Button
                                size="sm"
                                variant="outline"
                                className="w-full border-amber-300 text-amber-700 hover:bg-amber-50 dark:text-amber-400 dark:border-amber-700 dark:hover:bg-amber-950/30"
                                onClick={() => askConfirm({
                                  title: "Clear device binding?",
                                  description: `The customer will be able to bind a new device on next login and will complete enhanced MFA. A ${CBN_REACTIVATION_DAILY_LIMIT_LABEL}/day limit applies for ${CBN_REACTIVATION_HOURS} hours after re-binding (CBN).`,
                                  confirmLabel: "Clear binding",
                                  tone: "destructive",
                                  run: () => clearDeviceMutation.mutate({ userId: userDetail.user.id }),
                                })}
                                disabled={clearDeviceMutation.isPending}
                                data-testid="admin-clear-device-btn"
                              >
                                <Smartphone className="w-3.5 h-3.5 mr-1" />
                                {clearDeviceMutation.isPending ? "Clearing..." : "Clear Device Binding"}
                              </Button>
                            </div>
                          )}

                          {/* Card Access — freeze/unfreeze all of the customer's cards via the
                              enforced issuer-confirmed lifecycle, not a decorative flag. */}
                          {custTab === "security" && userDetail.user?.id !== SUPER_ADMIN_ID && (
                            <div className="border-t border-border/50 pt-4 space-y-2">
                              <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Card Access</p>
                              {(() => {
                                const cards = userCards ?? [];
                                const total = cards.length;
                                const frozen = cards.filter((c: any) => c.status === "frozen").length;
                                const adminFrozen = cards.filter((c: any) => c.status === "frozen" && c.freezeReason === "ADMIN_RISK").length;
                                const freezable = cards.filter((c: any) => c.status === "active" || c.status === "unfreeze_pending").length;
                                if (total === 0) {
                                  return <p className="text-xs text-muted-foreground">This customer has no cards.</p>;
                                }
                                return (
                                  <>
                                    <p className="text-xs text-muted-foreground">
                                      {total} card{total === 1 ? "" : "s"} · {freezable} active · {frozen} frozen{adminFrozen ? ` (${adminFrozen} by an admin)` : ""}.
                                    </p>
                                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                                      Freezing blocks every active card at the issuer. Unfreeze lifts <strong className="text-foreground">only</strong> cards an admin froze — a fraud, PND or device hold stays in place.
                                    </p>
                                    <Input
                                      placeholder="Audit reason (required, min 5 chars)..."
                                      value={cardFreezeReason}
                                      onChange={(e) => setCardFreezeReason(e.target.value)}
                                      className="text-sm"
                                      data-testid="admin-card-freeze-reason"
                                    />
                                    <div className="flex gap-2">
                                      <Button
                                        variant="destructive"
                                        size="sm"
                                        className="flex-1"
                                        disabled={cardFreezeReason.trim().length < 5 || freezable === 0 || freezeCardsMutation.isPending}
                                        onClick={() => askConfirm({
                                          title: "Freeze all cards?",
                                          description: "Every active card this customer holds will be blocked at the issuer immediately. Incoming deposits are unaffected.",
                                          confirmLabel: "Freeze cards",
                                          tone: "destructive",
                                          run: () => freezeCardsMutation.mutate({ userId: userDetail.user.id, reason: cardFreezeReason }),
                                        })}
                                        data-testid="admin-freeze-cards-btn"
                                      >
                                        <Lock className="w-3.5 h-3.5 mr-1" /> {freezeCardsMutation.isPending ? "Freezing..." : "Freeze cards"}
                                      </Button>
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        className="flex-1"
                                        disabled={cardFreezeReason.trim().length < 5 || adminFrozen === 0 || unfreezeCardsMutation.isPending}
                                        onClick={() => askConfirm({
                                          title: "Unfreeze admin-frozen cards?",
                                          description: "Lifts only the cards an admin froze. Cards frozen for fraud, PND, device compromise or by the customer will stay frozen.",
                                          confirmLabel: "Unfreeze cards",
                                          run: () => unfreezeCardsMutation.mutate({ userId: userDetail.user.id, reason: cardFreezeReason }),
                                        })}
                                        data-testid="admin-unfreeze-cards-btn"
                                      >
                                        <Undo2 className="w-3.5 h-3.5 mr-1" /> {unfreezeCardsMutation.isPending ? "Unfreezing..." : "Unfreeze"}
                                      </Button>
                                    </div>
                                  </>
                                );
                              })()}
                            </div>
                          )}

                          {/* KYC Tier Override */}
                          {custTab === "profile-kyc" && (
                          <div className="border-t border-border/50 pt-4 space-y-2">
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">KYC Tier Override</p>
                            <div className="flex gap-1">
                              {([0, 1, 2, 3] as const).map((tier) => (
                                <button
                                  key={tier}
                                  onClick={() => {
                                    if ((userDetail.user?.kycTier ?? 0) === tier) return;
                                    askConfirm({
                                      title: `Override KYC to Tier ${tier}?`,
                                      description: "This overrides the customer's verified KYC tier and changes their transaction and balance limits immediately. Use only with documented justification.",
                                      confirmLabel: `Set Tier ${tier}`,
                                      tone: "destructive",
                                      run: () => kycOverrideMutation.mutate({ userId: userDetail.user.id, tier }),
                                    });
                                  }}
                                  disabled={kycOverrideMutation.isPending}
                                  className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-colors ${(userDetail.user?.kycTier ?? 0) === tier ? "bg-primary-fill text-primary-foreground" : "bg-muted hover:bg-muted/80 text-foreground"}`}
                                  data-testid={`admin-kyc-tier-${tier}`}
                                >
                                  T{tier}
                                </button>
                              ))}
                            </div>
                            {kycOverrideMutation.isPending && <p className="text-xs text-muted-foreground text-center">Updating...</p>}
                          </div>
                          )}

                          {/* RBAC Role Assignments — super-admin only */}
                          {custTab === "features" && isSuperAdmin && userDetail.user?.id !== SUPER_ADMIN_ID && userDetail.user?.isAdmin && (
                            <div className="border-t border-border/50 pt-4">
                              <h4 className="text-sm font-bold mb-3">Role Permissions (RBAC)</h4>
                              <div className="space-y-2">
                                {[
                                  { key: "isFinanceAdmin", label: "Finance Admin", desc: "Revenue & balance adjustments" },
                                  { key: "isComplianceAdmin", label: "Compliance Admin", desc: "KYC/AML review, fraud alerts, STR export" },
                                  { key: "isSupportAdmin", label: "Support Admin", desc: "Support chat & tickets" },
                                  { key: "isCardAdmin", label: "Card Admin", desc: "Card management & support" },
                                ].map(({ key, label, desc }) => (
                                  <div key={key} className="flex items-center justify-between p-2 rounded-lg bg-muted/50">
                                    <div>
                                      <p className="text-xs font-semibold">{label}</p>
                                      <p className="text-micro text-muted-foreground">{desc}</p>
                                    </div>
                                    <button
                                      onClick={() => askConfirm({
                                        title: userDetail.user[key] ? `Remove ${label}?` : `Grant ${label}?`,
                                        description: `${desc}. This changes what this admin can do across the console.`,
                                        confirmLabel: userDetail.user[key] ? "Remove role" : "Grant role",
                                        tone: userDetail.user[key] ? "destructive" : "default",
                                        run: () => rbacMutation.mutate({ userId: userDetail.user.id, updates: { [key]: !userDetail.user[key] } }),
                                      })}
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
                          {custTab === "features" && userDetail.user?.id !== SUPER_ADMIN_ID && (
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
                              <Button size="sm" className="w-full mt-2" onClick={() => askConfirm({
                                title: "Save access permissions?",
                                description: "This updates which services the customer can use, effective immediately. Any box left unticked is disabled for them.",
                                confirmLabel: "Save permissions",
                                run: () => permissionsMutation.mutate({ ...permissions, restrictionReason }),
                              })} disabled={permissionsMutation.isPending} data-testid="admin-permissions-save">
                                {permissionsMutation.isPending ? "Saving..." : "Save Permissions"}
                              </Button>
                            </div>
                          )}
                          </>
                        )}
                        {/*
                          The way through to the actions, rather than a dead end. An agent who has found
                          the right customer here should not have to re-find them by account number.
                        */}
                        {!withControls && userDetail.user?.id !== SUPER_ADMIN_ID && (
                          <div className="border-t border-border/50 pt-4 space-y-2">
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide">Manage this customer</p>
                            <p className="text-xs text-muted-foreground">
                              Balance, restrictions, locks and KYC tier are on the Account Controls desk.
                            </p>
                            <Button
                              size="sm"
                              variant="outline"
                              className="w-full border-primary/30 text-primary hover:bg-primary/5"
                              onClick={() => navigateToTab("customer-controls")}
                              data-testid="btn-open-customer-controls"
                            >
                              <SlidersHorizontal className="w-3.5 h-3.5 mr-1" /> Open Account Controls
                            </Button>
                          </div>
                        )}
                      </div>

                      {/* Transactions — always beside the read-only record; on the control desk it
                          is the ledger under the Financial Operations tab. */}
                      {(!withControls || custTab === "financial") && (
                      <div className="lg:col-span-2 bg-card border border-border/60 rounded-2xl p-6">
                        <h3 className="font-bold mb-4">Transaction Ledger ({userDetail.transactions?.length || 0})</h3>
                        {userDetail.transactions && userDetail.transactions.length > 0 ? (
                          <div className="space-y-2 max-h-[500px] overflow-y-auto">
                            {userDetail.transactions.map((tx: any) => {
                              const Icon = getTxIcon(tx.type);
                              const txDate = tx.createdAt ? formatDate(tx.createdAt, "MMM d, HH:mm") : "—";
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
                                    <p className="text-xs font-bold">{nairaExact(tx.amount)}</p>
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
                      )}
                    </div>
    );
  };

  const navGroups: { label: string; items: typeof tabs }[] = [
    /*
     * The sidebar is organised around the operational workflow of a banking ops desk, not
     * around which table a screen happens to read. A staff member starts from a customer, a
     * transaction, a case, a card or a reference and moves to the related records, so the
     * groups are named for those jobs.
     *
     * Every declared tab must appear in exactly one group — admin-tabs-are-reachable.test.ts
     * fails if a tab is declared but named by no group (which is how a screen ends up reachable
     * only by restoring a URL). Empty groups are dropped by the filter below, so role-gated tabs
     * that are absent for this admin simply collapse their heading.
     */
    { label: "Dashboard", items: tabs.filter(t => t.key === "overview") },
    // Customers — find a customer, work their record, and the customer-lifecycle queues.
    { label: "Customers", items: tabs.filter(t => ["customer-360", "customer-controls", "users", "kyc", "profile-changes", "limit-upgrades"].includes(t.key)) },
    { label: "Transactions", items: tabs.filter(t => ["transactions"].includes(t.key)) },
    // Cases & Disputes — reported transactions and the live-handoff queue, kept distinct from chat.
    { label: "Cases & Disputes", items: tabs.filter(t => ["support", "support-ai"].includes(t.key)) },
    // Fraud & Security — the dedicated investigation and monitoring surfaces.
    { label: "Fraud & Security", items: tabs.filter(t => ["fraud", "risk", "security", "compliance", "tx-monitor", "doc-vault", "str-report"].includes(t.key)) },
    // Cards — the support desk, the operational queues, and the configuration, in that order:
    // most-used first, and the one that changes pricing last.
    { label: "Cards", items: tabs.filter(t => ["cards-support", "cards-ops", "cards-settings"].includes(t.key)) },
    // Refunds & Approvals — the money-correction dual-control workflow (refunds, reversals,
    // balance adjustments, restrictions) all land here for a second pair of eyes.
    { label: "Refunds & Approvals", items: tabs.filter(t => ["approvals"].includes(t.key)) },
    // Providers & Reconciliation — partner-bank/provider integration and vend reconciliation.
    { label: "Providers & Reconciliation", items: tabs.filter(t => ["bill-reconciliation", "psb-integration", "biller-pricing"].includes(t.key)) },
    { label: "Finance", items: tabs.filter(t => ["revenue", "pricing", "referrals"].includes(t.key)) },
    /*
     * EMAIL is its own group: the five screens are one workflow — compose, watch it go out, check
     * who it reached, manage consent, read what came back.
     */
    { label: "Email", items: tabs.filter(t => ["email-compose", "email-campaigns", "email-audiences", "email-subscribers", "email-inbound", "email-broadcast"].includes(t.key)) },
    // Audit — the immutable trails, given their own heading rather than buried under System.
    { label: "Audit", items: tabs.filter(t => ["audit", "audit-log"].includes(t.key)) },
    { label: "Staff & System", items: tabs.filter(t => ["admin-members", "controls", "banners", "brands", "notifications", "bill-catalogue"].includes(t.key)) },
  ].filter(g => g.items.length > 0);

  const filteredUsers = (allUsers ?? []).filter(u =>
    !search || u.email?.toLowerCase().includes(filterText) || u.firstName?.toLowerCase().includes(filterText)
  );
  const filteredTxs = (allTxs ?? []).filter(t =>
    !search || t.type?.toLowerCase().includes(filterText) || t.note?.toLowerCase().includes(filterText)
  );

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
          {/* Tapping your identity opens your Profile / Account page — standard placement, away from
              the customer screens. */}
          <button
            type="button"
            onClick={() => { navigateToTab("profile"); setMobileSidebarOpen(false); }}
            className="w-full text-left flex items-center gap-3 px-3 py-2.5 rounded-lg bg-sidebar-accent border border-sidebar-border mt-1 hover:bg-sidebar-primary/10 transition-colors"
            data-testid="btn-open-my-profile"
          >
            {user?.profileImageUrl ? (
              <img src={user.profileImageUrl} className="w-8 h-8 rounded-full object-cover ring-2 ring-sidebar-primary/30 shrink-0" alt="avatar" />
            ) : (
              <div className="w-8 h-8 rounded-full bg-sidebar-primary flex items-center justify-center text-white text-xs font-bold shrink-0">
                {(staffIdentity.fullName?.[0] || user?.firstName?.[0] || "A").toUpperCase()}
              </div>
            )}
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1">
                <p className="text-xs font-bold text-sidebar-foreground truncate">
                  {/*
                    The STAFFING name in preference to the profile first name.

                    `user.firstName` is the customer-facing profile name and the operator can edit it;
                    the staffing name is the one an audit line resolves to. Showing the staffing name
                    here means the console names the officer the same way the trail does — otherwise
                    somebody comparing a log entry to the console sees two different people.
                  */}
                  {staffIdentity.fullName || user?.firstName || "Admin"}
                </p>
                {isSuperAdmin && <Crown className="w-3 h-3 text-yellow-400 shrink-0" />}
              </div>
              {/* The staff ID above the email: it is the identifier that matters here. */}
              {staffIdentity.staffId && (
                <p
                  className="text-micro font-mono text-sidebar-foreground/70 truncate"
                  data-testid="admin-sidebar-staff-id"
                >
                  {staffIdentity.staffId}
                  {staffIdentity.department && staffIdentity.department !== "UNASSIGNED"
                    ? ` · ${staffIdentity.department.replace(/_/g, " ")}`
                    : ""}
                </p>
              )}
              {/* The STAFF account's corporate email — not a customer profile email, which could be
                  a stale consumer session on the shared API domain. */}
              <p className="text-micro text-sidebar-foreground/50 truncate">{staffIdentity.email || user?.email}</p>
            </div>
          </button>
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
            {/*
              ── The acting officer's identity ──────────────────────────────────
              Name and staff ID, in the top bar, on every screen of the console.

              It is here rather than only in the sidebar because of what it is for: every action taken
              in this console is written to the audit trail under this staff ID, and the person taking
              the action should be able to see which identity they are acting as without navigating
              anywhere. That matters most in the case it is designed for — a shared workstation, or an
              operator who has two accounts — where acting as the wrong identity is silent and
              permanent in an append-only table.

              Renders nothing at all when there is no staffing record, rather than a dash. A missing
              badge is a gap somebody notices and completes; a placeholder is furniture.
            */}
            {staffIdentity.staffId && (
              <div
                className="hidden md:flex flex-col items-end leading-tight px-2.5 py-1 rounded-lg bg-muted/60 border border-border/60"
                data-testid="admin-staff-identity"
                title={
                  staffIdentity.department && staffIdentity.department !== "UNASSIGNED"
                    ? `${staffIdentity.fullName ?? ""} · ${staffIdentity.department}`
                    : staffIdentity.fullName ?? undefined
                }
              >
                <span className="text-caption font-semibold text-admin-content-foreground">
                  {staffIdentity.fullName ?? "Admin"}
                </span>
                <span
                  className="text-[10px] font-mono font-semibold text-admin-muted-foreground tracking-wide"
                  data-testid="admin-staff-id"
                >
                  {staffIdentity.staffId}
                </span>
              </div>
            )}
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
        {tab === "profile" && (
          <div className="space-y-4 max-w-2xl">
              {/* ── Your passkeys ──
                  On the staff Profile page, and for every admin rather than only super-admins,
                  because every admin has to enrol before passkey enforcement can be switched on.
                  The Profile page is opened from the identity card and is not role-gated, so a
                  screen only super-admins can reach would make enrolment impossible. */}
              {/*
                Your own staff record, beside your sign-in keys and for the same reason: every admin needs
                it, so it cannot live on a tab only super admins can reach. Read-only, with one action —
                ask for a name correction. See MyStaffProfile.
              */}
              <MyStaffProfile active={tab === "profile"} />
  
              {/* ── Security ── change password, sign-in keys (2FA). Every staff member can reach it. */}
              <h2 className="text-xs font-bold uppercase tracking-wide text-muted-foreground pt-2">Security</h2>
              <StaffPasswordCard />
  
              <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4" data-testid="admin-passkey-card">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold flex items-center gap-2">
                      <Fingerprint className="w-4 h-4" /> Your sign-in keys
                    </h3>
                    <p className="text-xs text-muted-foreground mt-1">
                      {passkeys.length === 0
                        ? "You are signing in with an emailed code. Register a security key or this device to stop using codes."
                        : "Emailed codes are no longer accepted for your account. Keep a second device registered so losing one does not lock you out."}
                    </p>
                  </div>
                  {passkeyData?.enforcementOn && (
                    <span className="shrink-0 text-micro font-bold px-2 py-1 rounded-full bg-green-500/15 text-green-600">
                      REQUIRED
                    </span>
                  )}
                </div>
  
                {passkeys.length > 0 && (
                  <div className="space-y-2">
                    {passkeys.map((k: any) => (
                      <div key={k.id} className="flex items-center justify-between gap-3 p-2 rounded-lg bg-muted/50" data-testid={`passkey-${k.id}`}>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold truncate">{k.deviceLabel || "Unnamed device"}</p>
                          <p className="text-micro text-muted-foreground">
                            Added {k.createdAt ? new Date(k.createdAt).toLocaleDateString() : "—"}
                            {k.lastUsedAt ? ` · last used ${new Date(k.lastUsedAt).toLocaleDateString()}` : " · never used"}
                          </p>
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="shrink-0 text-destructive"
                          disabled={revokePasskeyMutation.isPending}
                          onClick={() => revokePasskeyMutation.mutate(k.id)}
                          data-testid={`passkey-remove-${k.id}`}
                        >
                          Remove
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
  
                <div className="flex flex-col sm:flex-row gap-2">
                  <Input
                    value={passkeyLabel}
                    onChange={(e) => setPasskeyLabel(e.target.value)}
                    placeholder="Name this device (e.g. YubiKey 5C)"
                    className="text-sm"
                    data-testid="passkey-label-input"
                  />
                  <Button onClick={enrolPasskey} disabled={passkeyBusy} className="shrink-0" data-testid="passkey-enrol-btn">
                    <KeyRound className="w-4 h-4 mr-1" />
                    {passkeyBusy ? "Waiting for device…" : "Register a key"}
                  </Button>
                </div>
              </div>
  
          </div>
        )}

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
                  <StatCard icon={TrendingUp} label="Total Volume" value={nairaExact(stats?.totalVolume)} color="bg-gradient-to-br from-purple-500 to-pink-500" />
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
            </div>

            {/*
              The reveal step-up dialog is mounted inside `renderCustomerDetail`, beside its
              trigger, so it works from every screen that shows the record — not only here.
            */}

            {selectedUserId ? (
              <div className="space-y-4">
                {userDetailLoading ? (
                  <div className="space-y-4">{Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>
                ) : userDetail ? (
                  renderCustomerDetail(false)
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

        {/*
          ── Account Controls ──────────────────────────────────────────────────
          The desk. An agent has a customer on the phone reading out their account number;
          this is where that number becomes a record they can act on. Deliberately the only
          place in the console where a customer can be restricted, credited, suspended or
          unlocked — see `renderCustomerDetail` for why that is one implementation.
        */}
        {tab === "customer-controls" && (
          <div className="space-y-4">
            <div className="bg-card border border-border/60 rounded-2xl p-6 shadow-e1">
              <div className="flex items-start gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                  <SlidersHorizontal className="w-5 h-5 text-primary" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-bold">Account Controls</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Enter a customer's 10-digit account number to open their record and manage
                    restrictions, balance, locks and KYC tier.
                  </p>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <Input
                    value={lookupAccount}
                    /*
                     * Digits only, capped at ten. A pasted "0123 456 789" or an account number
                     * copied out of an email with a stray space should just work — an agent
                     * retyping a number they already have is how the wrong one gets typed.
                     */
                    onChange={(e) => setLookupAccount(e.target.value.replace(/\D/g, "").slice(0, 10))}
                    onKeyDown={(e) => { if (e.key === "Enter") submitLookup(); }}
                    placeholder="10-digit account number"
                    inputMode="numeric"
                    className="pl-9 font-mono tracking-wide"
                    data-testid="input-controls-account"
                  />
                </div>
                <Button
                  onClick={submitLookup}
                  disabled={lookupAccount.replace(/\D/g, "").length !== 10 || lookupQuery.isFetching}
                  className="shrink-0"
                  data-testid="btn-controls-lookup"
                >
                  {lookupQuery.isFetching ? "Looking up..." : "Open record"}
                </Button>
              </div>

              {/* Progress against the ten digits, so "Open record" being disabled is explained. */}
              {lookupAccount.length > 0 && lookupAccount.length < 10 && (
                <p className="text-xs text-muted-foreground mt-2">
                  {10 - lookupAccount.length} more digit{10 - lookupAccount.length === 1 ? "" : "s"} needed.
                </p>
              )}

              {lookupQuery.isError && (
                <div
                  className="mt-3 px-3 py-2 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg"
                  data-testid="controls-lookup-error"
                >
                  <p className="text-xs font-semibold text-red-700 dark:text-red-400">
                    {(lookupQuery.error as Error)?.message || "Could not look up that account number."}
                  </p>
                  <p className="text-xs text-red-600 dark:text-red-500 mt-0.5">
                    Check the number with the customer. Nothing has been changed.
                  </p>
                </div>
              )}
            </div>

            {selectedUserId ? (
              userDetailLoading ? (
                <div className="space-y-4">{Array(3).fill(null).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>
              ) : userDetail ? (
                renderCustomerDetail(true)
              ) : (
                <p className="text-center text-muted-foreground">Customer record could not be loaded.</p>
              )
            ) : (
              !lookupQuery.isError && (
                <div className="text-center py-12 text-muted-foreground">
                  <SlidersHorizontal className="w-12 h-12 mx-auto mb-3 opacity-30" />
                  <p className="text-sm">No customer open</p>
                  <p className="text-xs mt-1">
                    Enter an account number above. Restrictions and balance changes are only
                    available from here.
                  </p>
                </div>
              )
            )}
          </div>
        )}

        {/*
          ── Fraud ─────────────────────────────────────────────────────────────
          The operator side of fraud/engine.ts, which scores every payment and can refuse one
          outright. All three endpoints existed and were correct; nothing called them, so a
          customer could be declined for suspected fraud and no screen showed it.
        */}
        {tab === "fraud" && (isSuperAdmin || isComplianceAdmin) && (
          <FraudQueue active={tab === "fraud"} />
        )}

        {tab === "risk" && (isSuperAdmin || isComplianceAdmin) && (
          <RiskPanel active={tab === "risk"} />
        )}

        {/*
          The trace replaces the transactions list rather than sitting above it. An investigator
          reading a trace is doing one thing, and a 6,000-row list underneath it is 6,000 chances
          to lose their place.
        */}
        {tab === "transactions" && traceTxId !== null && (
          <TransactionTrace
            txId={traceTxId}
            onBack={() => (historyDepth > 0 ? window.history.back() : setTraceTxId(null))}
            onDualControl={describeDualControl}
          />
        )}

        {tab === "transactions" && traceTxId === null && (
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
                        <p className="text-xs text-muted-foreground">₦{Number(t.amount).toLocaleString()} · {t.recipientBankName} · {t.createdAt ? formatDate(t.createdAt, "MMM d, h:mm a") : "—"}</p>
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
                      <Button size="sm" variant="ghost" className="text-xs text-muted-foreground" disabled={requeryTransferMut.isPending || resolveTransferMut.isPending}
                        onClick={() => { setResolveReason(""); setResolveAck(false); setResolveTransfer({ id: t.id, name: t.recipientAccountName, amount: Number(t.amount) }); }}
                        data-testid={`btn-resolve-transfer-${t.id}`}>
                        Already refunded elsewhere
                      </Button>
                    </div>
                  ))}
                </div>
                <p className="text-caption text-amber-700/80">Flagging never moves money — it only sends the transfer to “Refund approvals” below for a finance admin to approve. “Already refunded elsewhere” closes a stuck transfer without moving money, for when the customer was made whole another way.</p>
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
                        <p className="text-xs text-muted-foreground">{tx.createdAt ? formatDate(tx.createdAt, "MMM d, yyyy · h:mm a") : "—"}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`text-sm font-bold ${isIncoming ? "text-green-600 dark:text-green-400" : ""}`}>{isIncoming ? "+" : "−"}₦{Number(tx.amount).toLocaleString()}</p>
                        <StatusBadge status={tx.status} />
                      </div>
                      {/*
                        On every row, not only the failed ones. "It says completed but the money
                        never arrived" is the commonest dispute there is, and a trace button that
                        only appears on rows already known to be wrong cannot answer it.
                      */}
                      <Button size="sm" variant="ghost" className="text-xs shrink-0 gap-1"
                        onClick={() => navigateToTrace(Number(tx.id))}
                        data-testid={`btn-trace-tx-${tx.id}`}>
                        <Fingerprint className="w-3.5 h-3.5" /> Trace
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/*
          One Support Center. This replaced four panels that lived here: the
          Support tab (public web-form messages plus a live-chat sub-tab), the
          Live Chat tab, Landing Emails (read-only, answered by mailto) and
          Disputes. Each had its own queue, its own status words and no view of
          the others, so a complaint and the conversation about it could not be
          read together.
        */}
        {tab === "customer-360" && (
          <CustomerProfile onOpenCase={() => navigateToTab("support")} onOpenTrace={navigateToTrace} />
        )}
        {tab === "support" && <SupportCenter adminUserId={adminUserId} onOpenTrace={navigateToTrace} />}
        {tab === "support-ai" && <SupportAiCentre adminUserId={adminUserId} />}
        {tab === "admin-members" && (
          isSuperAdmin ? (
            <div className="space-y-4">
              {/* Admin Profile Settings — available to all admins */}
              <AdminProfilePanel user={user} />

              {/*
                ── The staffing roll ─────────────────────────────────────────────
                Above the privilege list on purpose. This is the record every audit line resolves to,
                and the list below it is about who currently HOLDS admin rights — related, and not the
                same question. The roll is also where the records the migration backfilled get their
                department set, which nothing else can do.
              */}
              {/*
                ── SUPER ADMIN ONLY, IN THE UI AS WELL AS ON THE SERVER ───────────
                Every route behind this panel — GET /api/admin/staff and both PATCHes — is already
                `isSuperAdminMiddleware`, so a non-super-admin could never actually change a
                department. But the panel was rendered for every admin, which meant an ordinary
                admin saw their own record with an "Edit" button and a department picker that
                403s on save.

                That is worse than it sounds. A control that looks available and always fails
                teaches an operator that the console is broken, and it advertises an action the
                organisation has decided is not theirs to take. A department is a staffing fact
                issued BY the organisation — somebody putting themselves in "EXECUTIVE" is not a
                control — so the affordance should not be there at all.

                Gated in the UI as well as the API, deliberately. The server check is the one that
                enforces it; this one is what stops the console making a promise it will not keep.
              */}
              {isSuperAdmin && (
                <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1">
                  <TabErrorBoundary label="Admin staff records">
                    {/*
                      The staff roll IS the management surface now: it lists staff accounts and lets a
                      super admin edit the name/department, change roles, and suspend/restore console
                      access — all on /api/staff/accounts. A name correction is an inline edit here, so
                      the old name-change request queue is gone.
                    */}
                    <AdminStaffRoll active={tab === "admin-members"} />
                  </TabErrorBoundary>
                </div>
              )}

              {/* ── Invite New Admin ── */}
              <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
                <div className="p-5 border-b border-border/50">
                  <h2 className="font-bold text-base">Invite New Admin</h2>
                  <p className="text-xs text-muted-foreground mt-1">Send a secure invite link via email. The recipient sets their own password.</p>
                </div>
                <div className="p-5 space-y-3">
                  <form onSubmit={handleSendInvite} className="flex flex-col sm:flex-row sm:flex-wrap gap-2">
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
                    {/*
                      The staffing name the audit trail will resolve to. Not the same thing as the
                      profile name the invitee types when they accept — that is theirs to change, and
                      this is not.
                    */}
                    <input
                      type="text"
                      required
                      value={inviteFullName}
                      onChange={e => { setInviteFullName(e.target.value); setInviteError(""); setInviteSuccess(""); }}
                      placeholder="Full name, e.g. Ada Obi"
                      className="flex-1 px-3 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                      data-testid="input-invite-full-name"
                    />
                    {/*
                      A closed list, matching ASSIGNABLE_DEPARTMENTS on the server. Free text produces
                      "Compliance", "compliance" and "Comp." in one column inside a month, and a
                      compliance export grouped by department then under-reports all of them.
                    */}
                    <select
                      required
                      value={inviteDepartment}
                      onChange={e => { setInviteDepartment(e.target.value); setInviteError(""); setInviteSuccess(""); }}
                      className="px-3 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0"
                      data-testid="select-invite-department"
                    >
                      <option value="">Department…</option>
                      <option value="COMPLIANCE">Compliance</option>
                      <option value="FINANCE">Finance</option>
                      <option value="CUSTOMER_SUPPORT">Customer Support</option>
                      <option value="OPERATIONS">Operations</option>
                      <option value="ENGINEERING">Engineering</option>
                      <option value="RISK">Risk</option>
                      <option value="EXECUTIVE">Executive</option>
                    </select>
                    <select
                      value={inviteRole}
                      onChange={e => setInviteRole(e.target.value)}
                      className="px-3 py-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 shrink-0"
                      data-testid="select-invite-role"
                    >
                      <option value="super_admin">Super Admin</option>
                      <option value="operations">Operations</option>
                      <option value="finance">Finance</option>
                      <option value="compliance">Compliance</option>
                      <option value="support">Support</option>
                      <option value="risk">Risk</option>
                      <option value="technical">Technical</option>
                      <option value="auditor">Auditor (read-only)</option>
                    </select>
                    <button
                      type="submit"
                      disabled={inviteLoading || !inviteEmail || !inviteFullName.trim() || !inviteDepartment}
                      className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary-fill text-primary-foreground font-semibold text-sm hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors shrink-0"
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
                {adminInvitesList.filter(i => !i.acceptedAt && new Date(i.expiresAt) > new Date()).length > 0 && (
                  <div className="border-t border-border/50">
                    <div className="px-5 py-3 border-b border-border/30">
                      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Pending Invitations</p>
                    </div>
                    <div className="divide-y divide-border/40">
                      {adminInvitesList.filter(i => !i.acceptedAt && new Date(i.expiresAt) > new Date()).map((inv: any) => (
                        <div key={inv.id} className="flex items-center gap-3 px-5 py-3">
                          <div className="w-8 h-8 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                            <Mail className="w-4 h-4 text-amber-600" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium truncate">{inv.email}</p>
                            <p className="text-xs text-muted-foreground">
                              {(Array.isArray(inv.roles) ? inv.roles : []).map((r: string) => r.replace(/_/g, " ")).join(", ") || "Staff"} · expires {new Date(inv.expiresAt).toLocaleDateString()}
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

        {/*
          ── Brand Logos Tab ──
          Biller logos and card-merchant brands. Both are "is this the right logo?",
          and until this existed the resolver's `review_needed` flag was set by the
          server and read by nobody.
        */}
        {tab === "brands" && <BrandsPanel />}
        {tab === "biller-pricing" && <BillerPricingPanel />}
        {/*
          The Kill Switches tab. It was a shell: the tab existed, the query fired on every visit
          and the mutation was defined, and NOTHING was rendered — so an operator reaching for
          these during an incident found an empty page. The backend was complete throughout.
        */}
        {tab === "controls" && <KillSwitchPanel />}
        {tab === "email-broadcast" && <EmailBroadcastPanel />}
        {/*
         * The Email module. Each is wrapped by the existing TabErrorBoundary via the same mechanism as
         * every other tab body, so a render failure in one screen cannot blank the console.
         */}
        {/*
         * `emailComposeCategory` carries the "Compose to this audience" deep link. It is cleared when
         * Compose is left, so returning to it later does not silently re-apply a category chosen for a
         * different send — a stale category on a screen that mails every customer is worth this much
         * care.
         */}
        {tab === "bill-catalogue" && <BillCatalogue />}
        {tab === "email-compose" && <EmailCompose initialCategory={emailComposeCategory} />}
        {tab === "email-campaigns" && (
          <EmailCampaigns onCompose={() => { setEmailComposeCategory(undefined); setTab("email-compose"); }} />
        )}
        {tab === "email-audiences" && (
          <EmailAudiences
            onComposeTo={(category) => { setEmailComposeCategory(category); setTab("email-compose"); }}
          />
        )}
        {tab === "email-subscribers" && <EmailSubscribers />}
        {tab === "email-inbound" && <EmailInboundLog />}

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
                {/*
                  Gross fees, cost of revenue and net profit are shown TOGETHER, because the three
                  only mean anything as a set: gross − cost = profit, and that identity now holds by
                  construction on the server (cost is derived from net margin, not summed from
                  `wholesale_cost`, which mixes in pass-through bill face values). Showing gross and
                  profit without the cost between them was how a ₦983 "loss" could be inferred from
                  two numbers that were each individually right.
                */}
                <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
                  {[
                    { label: "30-Day Volume", value: adminMoney(revenueAnalytics.summary.totalVolume), icon: TrendingUp, color: "text-blue-500", hint: "Completed transactions. Internal transfers counted once, not on both sides." },
                    { label: "Transactions", value: revenueAnalytics.summary.totalCount.toLocaleString(), icon: Activity, color: "text-green-500", hint: "Completed count over 30 days, internal transfers counted once." },
                    { label: "Gross Fees", value: adminMoney(revenueAnalytics.summary.totalRevenue), icon: DollarSign, color: "text-yellow-500", hint: "What we charged customers, before provider cost. Not profit." },
                    { label: "Cost of Revenue", value: adminMoney(revenueAnalytics.summary.totalProviderCost), icon: DollarSign, color: "text-orange-500", hint: "The part of those fees that went to providers. Gross fees − this = net profit." },
                    { label: "Net Profit", value: adminMoney(revenueAnalytics.summary.totalProfit), icon: DollarSign, color: "text-emerald-500", hint: "Gross fees less what those fees cost us. This is the earnings figure." },
                    { label: "Avg. Transaction", value: adminMoney(revenueAnalytics.summary.avgTransaction), icon: BarChart3, color: "text-purple-500", hint: "Volume ÷ count." },
                  ].map(({ label, value, icon: Icon, color, hint }) => (
                    <div key={label} className="bg-card border border-border/60 rounded-2xl p-4" title={hint}>
                      <div className="flex items-center gap-2 mb-2">
                        <Icon className={`w-4 h-4 ${color}`} />
                        <p className="text-xs text-muted-foreground font-medium">{label}</p>
                      </div>
                      <p className="text-xl font-bold">{value}</p>
                      <p className="text-micro text-muted-foreground/70 mt-1">{hint}</p>
                    </div>
                  ))}
                </div>

                {/*
                  ── The financial position ─────────────────────────────────────
                  Customer money and PulsePay's money, kept apart. The cards above are
                  30-day activity; this is the balance-sheet view, and it is the only place
                  the customer float appears — the single most important number in a wallet
                  business, which the console did not show at all.
                */}
                {positionLoading ? (
                  <Skeleton className="h-40 rounded-2xl" />
                ) : position ? (
                  <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1" data-testid="financial-position">
                    <h3 className="font-semibold text-sm">Financial position</h3>
                    <p className="text-micro text-muted-foreground mt-1">
                      Customer funds are a liability, not income. Nothing here is added across
                      the two columns, because doing so is how a wallet business convinces
                      itself it is profitable by holding other people's money.
                    </p>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
                      {[
                        {
                          heading: "Customer funds — held, not earned",
                          tone: "text-blue-500",
                          rows: [
                            ["Wallet balances", position.customerFunds?.walletBalances],
                            ["In savings vaults", position.customerFunds?.vaultSavings],
                            ["On cards", position.customerFunds?.cardBalances],
                            ["Total held", position.customerFunds?.total],
                            ["Largest single balance", position.customerFunds?.largestSingleBalance],
                          ],
                        },
                        {
                          heading: "Platform income — ours",
                          tone: "text-emerald-500",
                          rows: [
                            ["Gross fees", position.platformIncome?.grossFees],
                            ["Cost of those fees", position.platformIncome?.providerCost],
                            ["Net margin", position.platformIncome?.netMargin],
                            ["Paid to providers (pass-through)", position.platformIncome?.providerSettlement],
                          ],
                        },
                      ].map((col) => (
                        <div key={col.heading}>
                          <p className={`text-xs font-bold uppercase tracking-wide ${col.tone}`}>{col.heading}</p>
                          <div className="mt-2 space-y-1.5">
                            {col.rows
                              .filter(([, figure]) => figure && typeof (figure as any).value === "number")
                              .map(([label, figure]) => (
                                <div
                                  key={label as string}
                                  className="flex items-baseline justify-between gap-3 px-3 py-2 rounded-lg bg-muted/50"
                                  /*
                                    The provenance, on hover. Every figure carries the SQL that
                                    produced it and a note about what it is not — that is why
                                    `financialPosition` returns them, and dropping them would
                                    turn a traceable number back into an assertion.
                                  */
                                  title={`${(figure as any).note ?? ""}\n\n${(figure as any).source ?? ""}`}
                                >
                                  <span className="text-xs text-muted-foreground">{label as string}</span>
                                  <span className="text-sm font-bold tabular-nums shrink-0">
                                    {adminMoney((figure as any).value)}
                                  </span>
                                </div>
                              ))}
                          </div>
                        </div>
                      ))}
                    </div>

                    {/*
                      Loss-making operations, if any. A fee structure that costs more than it
                      earns hides comfortably inside a positive total, so the count is stated
                      rather than left to be inferred.
                    */}
                    {typeof position.platformIncome?.lossMakingRows?.value === "number" &&
                      position.platformIncome.lossMakingRows.value > 0 && (
                        <div
                          className="mt-4 px-3 py-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg"
                          data-testid="position-loss-making"
                        >
                          <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">
                            {position.platformIncome.lossMakingRows.value} operation
                            {position.platformIncome.lossMakingRows.value === 1 ? "" : "s"} cost more than
                            they earned
                          </p>
                          <p className="text-xs text-amber-600 dark:text-amber-500 mt-0.5">
                            {position.platformIncome.lossMakingRows.note}
                          </p>
                        </div>
                      )}
                  </div>
                ) : null}

                {/*
                  ── The fee ledger itself ──────────────────────────────────────
                  The individual rows behind every number above. This is the answer to "is the
                  revenue real": each line is a fee that was charged, with what it was for and
                  when. `/api/admin/revenue` returned these and nothing called it, so the only
                  way to see the underlying rows was to query the database.
                */}
                {ledger && ledger.rows.length > 0 && (
                  <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1" data-testid="fee-ledger">
                    <h3 className="font-semibold text-sm">Recent fees</h3>
                    <p className="text-micro text-muted-foreground mt-1">
                      The most recent {ledger.rows.length} of {ledger.totalRowCount.toLocaleString()} fee
                      records. Every figure on this tab is a sum over these rows.
                    </p>
                    <div className="mt-3 space-y-1.5 max-h-80 overflow-y-auto">
                      {ledger.rows.map((r) => (
                        <div
                          key={r.id}
                          className="flex flex-wrap items-baseline gap-2 px-3 py-2 rounded-lg bg-muted/50"
                          data-testid={`fee-row-${r.id}`}
                        >
                          <span className="text-micro font-mono px-1.5 py-0.5 rounded bg-foreground/5 text-muted-foreground shrink-0">
                            {r.type}
                          </span>
                          <span className="text-xs text-muted-foreground flex-1 min-w-0 truncate">
                            {r.description ?? "—"}
                          </span>
                          <span className="text-micro text-muted-foreground/70 shrink-0">
                            {r.createdAt ? formatDate(r.createdAt, "MMM d, HH:mm") : "—"}
                          </span>
                          <span className="text-xs font-bold tabular-nums shrink-0">
                            {adminMoney(Number(r.amount))}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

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
                                {expired ? "Expired" : inv.isUsed ? "Claimed — device locked" : "Active"} · expires {formatDate(inv.expiresAt, "MMM d, HH:mm")}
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
                    <span className="text-muted-foreground text-xs ml-auto">ran {formatDate(verifyResult.runAt, "HH:mm:ss")}</span>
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
                      {auditSuiteResult.summary.passed}/{auditSuiteResult.summary.total} checks · {auditSuiteResult.environment} · {formatDate(auditSuiteResult.runAt, "HH:mm:ss")}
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

            {/* The queue that replaces the emailed alerts — see SecurityEventLog.tsx */}
            <SecurityEventLog active={tab === "security"} />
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
                    className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold border transition-all ${notifTarget === "all" ? "bg-primary-fill text-primary-foreground border-primary" : "border-border text-muted-foreground hover:bg-muted"}`}
                    data-testid="notif-target-all"
                  >
                    <Users2 className="w-4 h-4" /> All Users
                  </button>
                  <button
                    onClick={() => setNotifTarget("user")}
                    className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold border transition-all ${notifTarget === "user" ? "bg-primary-fill text-primary-foreground border-primary" : "border-border text-muted-foreground hover:bg-muted"}`}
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

              {/* Banner image — turns this into a rich big-picture push (like the big apps). */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  Banner image <span className="normal-case text-micro font-normal">(optional · https link to a PNG/JPG)</span>
                </label>
                <Input
                  placeholder="https://…/promo.png — shows a big image on the phone"
                  value={notifImageUrl}
                  onChange={e => setNotifImageUrl(e.target.value)}
                  data-testid="input-notif-image"
                />
                {notifImageUrl.trim().startsWith("https://") ? (
                  <img
                    src={notifImageUrl.trim()}
                    alt="Banner preview"
                    className="mt-2 w-full max-h-44 rounded-xl object-cover border border-border"
                    onError={(e) => { e.currentTarget.style.display = "none"; }}
                    onLoad={(e) => { e.currentTarget.style.display = "block"; }}
                  />
                ) : null}
                <p className="text-micro text-muted-foreground">
                  Renders as a big-picture notification on Android. iOS shows the text (image needs a future native build).
                </p>
              </div>

              {/* Where a tap lands. */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  Opens on tap <span className="normal-case text-micro font-normal">(optional · defaults to Home)</span>
                </label>
                <Input
                  placeholder="/rewards"
                  value={notifLinkUrl}
                  onChange={e => setNotifLinkUrl(e.target.value)}
                  data-testid="input-notif-link"
                />
              </div>

              {/* ── Category & icon ─────────────────────────────────────── */}
              <div className="grid grid-cols-2 gap-3 mb-4">
                <div>
                  <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Feed category</label>
                  <select
                    value={notifCategory}
                    onChange={(e) => setNotifCategory(e.target.value as any)}
                    className="w-full bg-background border border-border rounded-xl px-3 py-2 text-sm"
                    data-testid="notif-category"
                  >
                    <option value="MONEY">Money</option>
                    <option value="SECURITY">Security</option>
                    <option value="ACCOUNT">Account</option>
                    <option value="NEWS">News</option>
                  </select>
                  {/*
                    Stated because it is not obvious: without an explicit category every
                    broadcast lands under Account, since the clients derive the tab from `type`
                    and every broadcast is `info`.
                  */}
                  <p className="text-[11px] text-muted-foreground mt-1">Which tab this appears under in the app.</p>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Icon badge</label>
                  <select
                    value={notifIcon}
                    onChange={(e) => setNotifIcon(e.target.value)}
                    className="w-full bg-background border border-border rounded-xl px-3 py-2 text-sm"
                    data-testid="notif-icon"
                  >
                    {["gift", "wallet", "card", "shield", "bell", "info", "alert", "trending-up"].map((i) => (
                      <option key={i} value={i}>{i}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="mb-4">
                <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Feed preview line</label>
                <Input
                  placeholder="One line shown in the notification list (optional)"
                  value={notifSummary}
                  onChange={(e) => setNotifSummary(e.target.value)}
                  maxLength={160}
                  data-testid="notif-summary"
                />
                <p className="text-[11px] text-muted-foreground mt-1">Falls back to the message body when empty.</p>
              </div>

              {/* ── Call to action ──────────────────────────────────────── */}
              <div className="mb-4 p-3 rounded-xl border border-border/60 space-y-3">
                <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wide">Call-to-action button</label>
                <select
                  value={notifActionType}
                  onChange={(e) => setNotifActionType(e.target.value as any)}
                  className="w-full bg-background border border-border rounded-xl px-3 py-2 text-sm"
                  data-testid="notif-action-type"
                >
                  <option value="NONE">No button</option>
                  <option value="INTERNAL_ROUTE">Open an app screen</option>
                  <option value="EXTERNAL_URL">Open a web link</option>
                </select>
                {notifActionType !== "NONE" && (
                  <>
                    <Input
                      placeholder={notifActionType === "INTERNAL_ROUTE" ? "/cards" : "https://…"}
                      value={notifActionTarget}
                      onChange={(e) => setNotifActionTarget(e.target.value)}
                      maxLength={200}
                      data-testid="notif-action-target"
                    />
                    <Input
                      placeholder='Button label, e.g. "Get Your Card"'
                      value={notifActionLabel}
                      onChange={(e) => setNotifActionLabel(e.target.value)}
                      maxLength={48}
                      data-testid="notif-action-label"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      {notifActionType === "INTERNAL_ROUTE"
                        ? "App screens are resolved against an allowlist — an unrecognised path falls back to the home tab rather than opening it."
                        : "Must be https. An http link is not opened."}
                    </p>
                  </>
                )}
              </div>

              {/* ── Delivery ────────────────────────────────────────────── */}
              <div className="mb-4 flex flex-wrap gap-4 text-sm">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={notifInApp} onChange={(e) => setNotifInApp(e.target.checked)} data-testid="notif-delivery-inapp" />
                  In-app feed
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={notifPush} onChange={(e) => setNotifPush(e.target.checked)} data-testid="notif-delivery-push" />
                  Push notification
                </label>
                {!notifInApp && (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400 w-full">
                    Push only — this will not be saved to the customer's notification list. Use for
                    time-bound messages that would be stale clutter later.
                  </p>
                )}
              </div>

              {/* ── Audience ────────────────────────────────────────────── */}
              {notifTarget === "all" && (
                <div className="mb-4 p-3 rounded-xl border border-border/60 space-y-3">
                  <label className="block text-xs font-semibold text-muted-foreground uppercase tracking-wide">Audience</label>
                  <div className="flex flex-wrap gap-2">
                    {[0, 1, 2, 3].map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => { setAudPreview(null); setAudTiers((prev) => prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]); }}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold border ${audTiers.includes(t) ? "bg-primary-fill text-primary-foreground border-primary" : "border-border text-muted-foreground"}`}
                        data-testid={`notif-aud-tier-${t}`}
                      >
                        Tier {t}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <Input placeholder="Min balance ₦" value={audMinBalance} onChange={(e) => { setAudPreview(null); setAudMinBalance(e.target.value); }} inputMode="numeric" data-testid="notif-aud-min" />
                    <Input placeholder="Max balance ₦" value={audMaxBalance} onChange={(e) => { setAudPreview(null); setAudMaxBalance(e.target.value); }} inputMode="numeric" data-testid="notif-aud-max" />
                  </div>
                  <select
                    value={audUsdCard}
                    onChange={(e) => { setAudPreview(null); setAudUsdCard(e.target.value as any); }}
                    className="w-full bg-background border border-border rounded-xl px-3 py-2 text-sm"
                    data-testid="notif-aud-card"
                  >
                    <option value="">USD card — any</option>
                    <option value="with">Holds a USD card</option>
                    <option value="without">Has no USD card</option>
                  </select>

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => previewAudienceMutation.mutate()}
                    disabled={previewAudienceMutation.isPending}
                    data-testid="notif-aud-preview"
                  >
                    {previewAudienceMutation.isPending ? "Counting…" : "Count recipients"}
                  </Button>

                  {audPreviewError && (
                    <p className="text-xs text-destructive" data-testid="notif-aud-error">{audPreviewError}</p>
                  )}
                  {audPreview && (
                    <div className="text-xs rounded-lg bg-muted/50 p-3" data-testid="notif-aud-result">
                      <p className="font-semibold text-foreground">
                        {audPreview.total.toLocaleString()} recipient{audPreview.total !== 1 ? "s" : ""}
                      </p>
                      <p className="text-muted-foreground mt-0.5">{audPreview.description}</p>
                      {audPreview.total === 0 && (
                        <p className="text-destructive mt-1">
                          This matches nobody — check the filters. The send will be refused.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              <Button
                onClick={() => {
                  if (!notifTitle.trim() || !notifBody.trim()) { toast({ title: "Title and message are required.", variant: "destructive" }); return; }
                  if (notifTarget === "user" && !notifUserId) { toast({ title: "Select a user first.", variant: "destructive" }); return; }
                  const image = notifImageUrl.trim();
                  if (image && !image.startsWith("https://")) { toast({ title: "Banner image must be an https link.", variant: "destructive" }); return; }
                  if (!notifInApp && !notifPush) { toast({ title: "Choose at least one delivery method.", variant: "destructive" }); return; }
                  /*
                   * A CTA needs both halves. The server refuses this too, but catching it here
                   * saves a round trip and, more importantly, names which half is missing — a
                   * target with no label renders no button at all, so the mistake is otherwise
                   * invisible after a successful send.
                   */
                  if (notifActionType !== "NONE" && (!notifActionTarget.trim() || !notifActionLabel.trim())) {
                    toast({ title: "A call-to-action needs both a destination and a button label.", variant: "destructive" });
                    return;
                  }
                  sendNotifMutation.mutate({
                    target: notifTarget,
                    userId: notifTarget === "user" ? notifUserId : undefined,
                    title: notifTitle.trim(),
                    body: notifBody.trim(),
                    type: notifType,
                    imageUrl: image || undefined,
                    linkUrl: notifLinkUrl.trim() || undefined,
                    category: notifCategory,
                    iconType: notifIcon,
                    shortSummary: notifSummary.trim() || undefined,
                    actionType: notifActionType,
                    actionTarget: notifActionType === "NONE" ? undefined : notifActionTarget.trim(),
                    actionLabel: notifActionType === "NONE" ? undefined : notifActionLabel.trim(),
                    inApp: notifInApp,
                    push: notifPush,
                    audience: notifTarget === "all" ? {
                      kycTiers: audTiers.length ? audTiers : undefined,
                      minBalance: audMinBalance === "" ? undefined : Number(audMinBalance),
                      maxBalance: audMaxBalance === "" ? undefined : Number(audMaxBalance),
                      usdCard: audUsdCard || undefined,
                    } : undefined,
                  });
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

        {/* ── Admin Audit Log ─────────────────────────────────────────────── */}
        {tab === "audit-log" && (
          <AuditLogPanel apiBase={API_BASE} />
        )}

        {/* ── 9PSB integration diagnostics ────────────────────────────────── */}
        {tab === "psb-integration" && (
          <TabErrorBoundary label="9PSB Integration">
            <PsbIntegrationPanel />
          </TabErrorBoundary>
        )}

        {/* ── Dual-control approvals ── */}
        {tab === "approvals" && (
          <TabErrorBoundary label="Approvals">
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-bold text-foreground">Pending Approvals</h2>
                <p className="text-sm text-muted-foreground">
                  Manual balance adjustments, reinstatements and system limit changes need a
                  second administrator. You cannot approve a request you raised yourself.
                </p>
              </div>

              {pendingActions.length === 0 ? (
                <div className="bg-card border border-border/60 rounded-2xl p-5">
                  <p className="text-sm text-muted-foreground">Nothing is waiting for approval.</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {pendingActions.map((a: any) => {
                    let values: Record<string, any> = {};
                    try { values = JSON.parse(a.payload ?? "{}"); } catch { values = {}; }
                    const decided = a.state !== "PENDING";
                    return (
                      <div key={a.id} className="bg-card border border-border/60 rounded-2xl p-4 space-y-3" data-testid={`approval-${a.id}`}>
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-bold truncate">{a.actionKey.replace(/_/g, " ")}</p>
                            <p className="text-micro text-muted-foreground">
                              {a.method} {a.path}
                            </p>
                          </div>
                          <span className={`shrink-0 text-micro font-bold px-2 py-1 rounded-full ${
                            a.state === "PENDING" ? (a.isExpired ? "bg-muted text-muted-foreground" : "bg-amber-500/15 text-amber-600")
                            : a.state === "APPROVED" ? "bg-green-500/15 text-green-600"
                            : a.state === "EXECUTED" ? "bg-blue-500/15 text-blue-600"
                            : "bg-muted text-muted-foreground"
                          }`}>
                            {a.isExpired && a.state === "PENDING" ? "EXPIRED" : a.state}
                          </span>
                        </div>

                        {/* What is actually being approved. A queue that shows only the
                            action name turns the second pair of eyes into a click. */}
                        <div className="rounded-lg bg-muted/50 p-3 space-y-1">
                          {Object.keys(values).length === 0
                            ? <p className="text-micro text-muted-foreground">No parameters.</p>
                            : Object.entries(values).map(([k, v]) => (
                              <div key={k} className="flex items-center justify-between gap-3 text-xs">
                                <span className="text-muted-foreground">{k}</span>
                                <span className="font-semibold tabular-nums truncate">{String(v)}</span>
                              </div>
                            ))}
                          {a.targetId && (
                            <div className="flex items-center justify-between gap-3 text-xs">
                              <span className="text-muted-foreground">target</span>
                              <span className="font-semibold truncate">{a.targetId}</span>
                            </div>
                          )}
                        </div>

                        <div className="text-micro text-muted-foreground space-y-0.5">
                          <p>Requested by {a.requestedByEmail || a.requestedBy}{a.isOwnRequest ? " (you)" : ""}</p>
                          {a.reason && <p>Reason: {a.reason}</p>}
                          {a.approvedByEmail && <p>Approved by {a.approvedByEmail}</p>}
                          {a.rejectionReason && <p>Rejected: {a.rejectionReason}</p>}
                          <p>Expires {new Date(a.expiresAt).toLocaleString()}</p>
                        </div>

                        {!decided && !a.isExpired && (
                          <div className="flex gap-2">
                            <Button
                              size="sm"
                              className="flex-1"
                              // Disabled rather than hidden: the drafter should see that
                              // approval exists and that it is not theirs to give.
                              disabled={a.isOwnRequest || decideApprovalMutation.isPending}
                              onClick={() => decideApprovalMutation.mutate({ id: a.id, decision: "approve" })}
                              data-testid={`approval-approve-${a.id}`}
                            >
                              {a.isOwnRequest ? "Awaiting a colleague" : "Approve"}
                            </Button>
                            <Button
                              size="sm"
                              variant="destructive"
                              className="flex-1"
                              disabled={decideApprovalMutation.isPending}
                              onClick={() => decideApprovalMutation.mutate({ id: a.id, decision: "reject" })}
                              data-testid={`approval-reject-${a.id}`}
                            >
                              Reject
                            </Button>
                          </div>
                        )}
                        {a.state === "APPROVED" && (
                          <p className="text-micro text-green-600">
                            Approved. The administrator who raised it must now submit it again to carry it out.
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </TabErrorBoundary>
        )}


        {/* ── Dispute Detail Sidebar ── */}
        {/*
          The dispute detail sidebar lived here. Disputes are support cases now:
          existing rows were migrated into support_tickets and are worked in the
          Support Center, which shows the transaction, the customer, the
          conversation and the audit timeline in one place instead of a
          notes-and-status drawer.
        */}
        {/* ── Pricing Tiers & Referrals Tab ── */}
        {/*
          USD CARD FX.

          This tab had a query and a save mutation wired up and no JSX at all, so
          "Card Settings" rendered an empty page — the FX rate was only editable by
          hand in the database, which is why the customer-facing screen could not
          be trusted to display it.
        */}
        {/*
          ── CARD SUPPORT ────────────────────────────────────────────────────────
          
          One customer, one charge — and nothing else on the screen. Available to card admins as well
          as super admins, which is the point: the old combined tab was offered to card admins and
          then rendered nothing for them, so the desk was invisible to the staff who use it.
        */}
        {tab === "cards-support" && (isSuperAdmin || isCardAdmin) && (
          <div className="space-y-6">
            <div>
              <h2 className="text-lg font-bold text-foreground">Card Support</h2>
              <p className="text-sm text-muted-foreground">
                Find a customer's card from what they can tell you, read the charge they are calling
                about, and give money back the right way.
              </p>
            </div>
            <CardSupportPanel active={tab === "cards-support"} />
          </div>
        )}

        {/*
          ── CARD OPERATIONS ─────────────────────────────────────────────────────
          
          The queues, in the order money is most at risk. Every block here is a list that renders
          nothing when it is empty, so a quiet day is a short screen.
        */}
        {tab === "cards-ops" && (isSuperAdmin || isCardAdmin) && (
          <div className="space-y-6">
            <div>
              <h2 className="text-lg font-bold text-foreground">Card Operations</h2>
              <p className="text-sm text-muted-foreground">
                Money that is currently in neither the card nor the wallet, and the checks that find
                it. Read-only apart from approving a reversal the server has already derived.
              </p>
            </div>
            {/*
              ── STUCK WITHDRAWALS FIRST ─────────────────────────────────────────
              
              Above FX deliberately. Everything else on this tab is configuration; this is the only
              block where each row is a customer whose money is currently in neither their card nor
              their wallet, and it renders nothing at all when the queue is empty.
              
              It is here because the sweeper that produces these rows credits nothing by design, and
              the server function listing them — `withdrawalsNeedingReview()` — had no route and no
              caller for as long as it existed. Its docblock called it "withdrawals an operator needs
              to look at" and the sweeper's comment said they "surface in the operator queue". There
              was no operator queue, so a card debited with no wallet credit was resolvable only by
              somebody noticing in the database. See components/admin/CardWithdrawalReviewQueue.tsx.
            */}
            <CardWithdrawalReviewQueue active={tab === "cards-ops"} />

            {/*
              Money coming IN, checked against 9PSB's own ledger.

              Placed beside the card-withdrawal queue because it answers the mirror-image question and
              the same operators handle both: card withdrawals are "we debited the card, did the wallet
              get credited?", this is "the bank says money arrived, did we credit it at all?".

              Inbound funding had no reconciliation of any kind — a lost webhook meant money in the
              customer's 9PSB wallet, absent from our ledger, discovered by nobody. 9PSB's authoritative
              list was already implemented and had zero callers. See
              components/admin/InboundFundingReconciliation.tsx for why it reports and does not credit.
            */}
            <InboundFundingReconciliation active={tab === "cards-ops"} />

            {/*
              Card money integrity: the issuer's balance against ours, unresolved fundings, provider
              events we could not match, and any reversal awaiting a decision.

              Four tables recorded all of this and NOTHING could read them — the drift detector found
              the ₦2,998 unbacked balance on its first production run and the only person who saw it
              was whoever ran the SQL. Read-only apart from approving a reversal the server has
              already derived from the ledger; there is deliberately no way to type a card balance.
              See components/admin/CardReconciliationPanel.tsx.
            */}
            <CardReconciliationPanel active={tab === "cards-ops"} />
          </div>
        )}

        {/*
          ── CARD SETTINGS ───────────────────────────────────────────────────────
          
          Configuration only, and super-admin only — which matches the server: every route behind
          these controls is super-admin gated, so showing them to anyone else would render a screen
          whose every request 404s.
          
          Separated from the queues above because they are different jobs on different days. Changing
          the FX rate re-prices every future conversion; it does not belong on the screen somebody
          opens twenty times a shift to answer calls.
        */}
        {tab === "cards-settings" && isSuperAdmin && (
          <div className="space-y-6">
            <div>
              <h2 className="text-lg font-bold text-foreground">USD Card FX</h2>
              <p className="text-sm text-muted-foreground">
                The rate every NGN→USD card conversion uses. Changing it affects new conversions only.
              </p>
            </div>

            {cardSettingsLoading ? (
              <div className="bg-card border border-border/60 rounded-2xl p-5">
                <p className="text-sm text-muted-foreground">Loading FX configuration…</p>
              </div>
            ) : (
              <>
                {/* Effective rate summary — what a customer actually sees */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="bg-card border border-border/60 rounded-2xl p-4">
                    <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Wholesale Rate</p>
                    <p className="text-2xl font-bold tabular-nums">₦{fxBaseNum.toLocaleString("en-NG", { maximumFractionDigits: 2 })}</p>
                    <p className="text-micro text-muted-foreground mt-0.5">per $1</p>
                  </div>
                  <div className="bg-card border border-border/60 rounded-2xl p-4">
                    <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">FX Spread</p>
                    <p className="text-2xl font-bold tabular-nums">{(fxMarkupNum * 100).toFixed(2)}%</p>
                    <p className="text-micro text-muted-foreground mt-0.5">{fxMarkupNum} as a fraction</p>
                  </div>
                  <div className="bg-card border border-border/60 rounded-2xl p-4 ring-1 ring-primary/30">
                    <p className="text-micro font-bold text-primary uppercase tracking-wide mb-1">Customer Rate</p>
                    <p className="text-2xl font-bold tabular-nums" data-testid="fx-effective-rate">
                      ₦{fxEffective.toLocaleString("en-NG", { maximumFractionDigits: 2 })}
                    </p>
                    <p className="text-micro text-muted-foreground mt-0.5">what the app displays</p>
                  </div>
                  <div className="bg-card border border-border/60 rounded-2xl p-4">
                    <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Status</p>
                    <p className={`text-2xl font-bold ${fxValue("fx_is_active") === "false" ? "text-destructive" : "text-success"}`}>
                      {fxValue("fx_is_active") === "false" ? "Paused" : "Active"}
                    </p>
                    <p className="text-micro text-muted-foreground mt-0.5">
                      {fxSetting("fx_base_rate")?.updatedAt
                        ? `Updated ${formatDate(fxSetting("fx_base_rate").updatedAt, "MMM d, h:mm a")}`
                        : "Never updated"}
                    </p>
                  </div>
                </div>

                {/* Worked example, so a slipped decimal is obvious before saving */}
                <div className="bg-muted/40 border border-border/60 rounded-2xl px-5 py-4">
                  <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-2">Preview</p>
                  <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
                    {[2000, 5000, 10000, 20000].map((amt) => (
                      <span key={amt} className="tabular-nums">
                        ₦{amt.toLocaleString("en-NG")} →{" "}
                        <strong>${fxEffective > 0 ? (amt / fxEffective).toFixed(2) : "0.00"}</strong>
                      </span>
                    ))}
                  </div>
                </div>

                {/* Editable settings */}
                <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
                  <div className="p-5 border-b border-border/60">
                    <h3 className="font-bold">FX Configuration</h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Values are validated server-side. The spread is a fraction — 0.015 means 1.5%.
                    </p>
                    {/*
                      Funding and withdrawal are separate trades, so they have separate rates.
                      Funding BUYS dollars at whatever the market asks; withdrawal SELLS dollars
                      PulsePay already holds. One spread priced one direction correctly and the
                      other by accident.

                      Both withdrawal fields are optional and INHERIT the funding values when left
                      blank, which is why the panel states what is in effect rather than only what
                      is stored — an operator reading a blank field needs to know it is not "no
                      rate".
                    */}
                    <p className="text-xs text-muted-foreground mt-2 tabular-nums">
                      In effect now: funding{" "}
                      <strong>
                        ₦{fxEffective.toLocaleString("en-NG", { maximumFractionDigits: 2 })}/$
                      </strong>{" "}
                      · withdrawal{" "}
                      <strong>
                        ₦{fxWithdrawalEffective.toLocaleString("en-NG", { maximumFractionDigits: 2 })}/$
                      </strong>
                      {fxWithdrawalInherited ? " (inherited from funding)" : " (set separately)"}
                    </p>
                  </div>
                  <div className="p-5 grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {[
                      { key: "fx_base_rate", label: "Funding Wholesale Rate (₦ per $1)", placeholder: "1650", type: "number", step: "0.01", hint: "Wallet → card. What PulsePay pays for dollars." },
                      { key: "fx_markup_rate", label: "Funding Spread (fraction)", placeholder: "0.015", type: "number", step: "0.001", hint: "Added to the funding rate. 0.015 means the customer pays 1.5% above wholesale." },
                      {
                        key: "fx_withdrawal_base_rate",
                        label: "Withdrawal Rate (₦ per $1, optional)",
                        placeholder: "Inherits the funding rate",
                        type: "number",
                        step: "0.01",
                        hint: "Card → wallet. Leave blank to use the funding rate.",
                      },
                      {
                        key: "fx_withdrawal_markup_rate",
                        label: "Withdrawal Spread (fraction, optional)",
                        placeholder: "Inherits the funding spread",
                        type: "number",
                        step: "0.001",
                        hint: "Deducted from the proceeds. Leave blank to use the funding spread. 0 passes the rate through.",
                      },
                      { key: "fx_min_fund_ngn", label: "Minimum Funding (₦, optional)", placeholder: "No minimum", type: "number", step: "1" },
                      { key: "fx_max_fund_ngn", label: "Maximum Funding (₦, optional)", placeholder: "No maximum", type: "number", step: "1" },
                    ].map((f) => {
                      const saved = fxSetting(f.key);
                      const dirty = fxDraft[f.key] !== undefined && fxDraft[f.key] !== (saved?.value ?? "");
                      return (
                        <div key={f.key}>
                          <label className="text-micro font-bold text-muted-foreground uppercase">{f.label}</label>
                          <div className="flex gap-2 mt-1">
                            <input
                              type={f.type}
                              step={f.step}
                              value={fxValue(f.key)}
                              placeholder={f.placeholder}
                              onChange={(e) => setFxDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                              className="flex-1 h-9 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring/40"
                              data-testid={`fx-input-${f.key}`}
                            />
                            <button
                              disabled={!dirty || cardSettingMutation.isPending}
                              onClick={() => cardSettingMutation.mutate({ key: f.key, value: fxValue(f.key) })}
                              className="px-3 h-9 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold disabled:opacity-40 hover:opacity-90"
                              data-testid={`fx-save-${f.key}`}
                            >
                              Save
                            </button>
                          </div>
                          {f.hint && <p className="text-micro text-muted-foreground mt-1">{f.hint}</p>}
                          {!saved && (
                            <p className="text-micro text-muted-foreground mt-1">
                              Not set — the built-in default applies. Saving a value here creates it.
                            </p>
                          )}
                          {saved?.updatedBy && (
                            <p className="text-micro text-muted-foreground mt-1">
                              Last changed by {saved.updatedBy}
                              {saved.updatedAt ? ` · ${formatDate(saved.updatedAt, "MMM d, h:mm a")}` : ""}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div className="px-5 pb-5">
                    <label className="text-micro font-bold text-muted-foreground uppercase">Conversions Enabled</label>
                    <div className="flex gap-2 mt-1">
                      <select
                        value={fxValue("fx_is_active") || "true"}
                        onChange={(e) => setFxDraft((d) => ({ ...d, fx_is_active: e.target.value }))}
                        className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
                        data-testid="fx-input-active"
                      >
                        <option value="true">Active — customers can fund USD cards</option>
                        <option value="false">Paused — funding is refused</option>
                      </select>
                      <button
                        disabled={
                          cardSettingMutation.isPending ||
                          fxDraft.fx_is_active === undefined ||
                          fxDraft.fx_is_active === (fxSetting("fx_is_active")?.value ?? "true")
                        }
                        onClick={() => cardSettingMutation.mutate({ key: "fx_is_active", value: fxValue("fx_is_active") })}
                        className="px-3 h-9 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold disabled:opacity-40 hover:opacity-90"
                        data-testid="fx-save-active"
                      >
                        Save
                      </button>
                    </div>
                  </div>
                </div>

                {/*
                  Card prices. Same `card_settings` table, PATCH route and server-side
                  validation as the FX keys above.

                  Editable because a price is a commercial decision, not a code constant.
                  These were compiled in, so dropping the USD card from $3 to $2 meant a
                  deploy — and the figure was read from the constant in five separate places
                  (the pricing endpoint, the creation charge, the card-side ledger row, the
                  maintenance cron and its statement note), so a partial change would have
                  shown the customer one price and debited another.
                */}
                <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
                  <div className="p-5 border-b border-border/60">
                    <h3 className="font-bold">Card Pricing</h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      What customers pay to create and keep a card. USD prices are converted to naira at
                      the wholesale rate above when charged. Set any to 0 to make it free.
                    </p>
                  </div>
                  <div className="p-5 grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {[
                      {
                        key: "card_issuance_fee_usd",
                        label: "USD Card Creation ($)",
                        placeholder: "3",
                        step: "0.01",
                        hint: "One-off, charged when the card is created.",
                      },
                      {
                        key: "card_issuance_fee_ngn",
                        label: "NGN Card Creation (₦)",
                        placeholder: "2000",
                        step: "1",
                        hint: "Priced in naira directly, so the FX rate does not move it.",
                      },
                      {
                        key: "card_maintenance_fee_usd",
                        label: "Maintenance ($ / 30 days)",
                        placeholder: "2.00",
                        step: "0.01",
                        hint: "Charged every 30 days from the day the card is created. USD cards only.",
                      },
                    ].map((f) => {
                      const saved = fxSetting(f.key);
                      const dirty = fxDraft[f.key] !== undefined && fxDraft[f.key] !== (saved?.value ?? "");
                      return (
                        <div key={f.key}>
                          <label className="text-micro font-bold text-muted-foreground uppercase">{f.label}</label>
                          <div className="flex gap-2 mt-1">
                            <input
                              type="number"
                              step={f.step}
                              value={fxValue(f.key)}
                              placeholder={f.placeholder}
                              onChange={(e) => setFxDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                              className="flex-1 h-9 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring/40"
                              data-testid={`fx-input-${f.key}`}
                            />
                            <button
                              disabled={!dirty || cardSettingMutation.isPending}
                              onClick={() => cardSettingMutation.mutate({ key: f.key, value: fxValue(f.key) })}
                              className="px-3 h-9 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold disabled:opacity-40 hover:opacity-90"
                              data-testid={`fx-save-${f.key}`}
                            >
                              Save
                            </button>
                          </div>
                          <p className="text-micro text-muted-foreground mt-1">{f.hint}</p>
                          {!saved && (
                            <p className="text-micro text-muted-foreground mt-1">
                              Not set — the built-in default applies. Saving a value here creates it.
                            </p>
                          )}
                          {saved?.updatedBy && (
                            <p className="text-micro text-muted-foreground mt-1">
                              Last changed by {saved.updatedBy}
                              {saved.updatedAt ? ` · ${formatDate(saved.updatedAt, "MMM d, h:mm a")}` : ""}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/*
                  Declined-transaction handling. Same `card_settings` table, same PATCH
                  route and same server-side validation as the FX keys above — this panel
                  is separate only because the settings answer a different question.
                */}
                <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
                  <div className="p-5 border-b border-border/60">
                    <h3 className="font-bold">Declined Card Transactions</h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      The fee applies only when the provider confirms it charged us for the decline. Internal
                      errors, timeouts and duplicate events are never billed to the customer.
                    </p>
                  </div>
                  <div className="p-5 grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {[
                      {
                        key: "card_failed_txn_fee_usd",
                        label: "Failed Transaction Fee ($)",
                        placeholder: "1.00",
                        type: "number",
                        step: "0.01",
                        hint: "Set to 0 to stop charging for declines entirely.",
                      },
                      {
                        key: "card_failure_protection_threshold",
                        label: "Freeze After N Failures",
                        placeholder: "3",
                        type: "number",
                        step: "1",
                        hint: "Only eligible, confirmed-billable failures count.",
                      },
                      {
                        key: "card_failure_protection_window_hours",
                        label: "Counting Window (hours)",
                        placeholder: "24",
                        type: "number",
                        step: "1",
                        hint: "Failures older than this no longer count towards a freeze.",
                      },
                      {
                        key: "card_failure_protection_categories",
                        label: "Categories That Count",
                        placeholder: "INSUFFICIENT_FUNDS",
                        type: "text",
                        step: undefined,
                        hint: 'Comma-separated. Use "none" to disable freezing. A mistyped CVV or an unsupported merchant is not fixed by freezing the card.',
                      },
                    ].map((f) => {
                      const saved = fxSetting(f.key);
                      const dirty = fxDraft[f.key] !== undefined && fxDraft[f.key] !== (saved?.value ?? "");
                      return (
                        <div key={f.key}>
                          <label className="text-micro font-bold text-muted-foreground uppercase">{f.label}</label>
                          <div className="flex gap-2 mt-1">
                            <input
                              type={f.type}
                              step={f.step}
                              value={fxValue(f.key)}
                              placeholder={f.placeholder}
                              onChange={(e) => setFxDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                              className="flex-1 h-9 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring/40"
                              data-testid={`fx-input-${f.key}`}
                            />
                            <button
                              disabled={!dirty || cardSettingMutation.isPending}
                              onClick={() => cardSettingMutation.mutate({ key: f.key, value: fxValue(f.key) })}
                              className="px-3 h-9 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold disabled:opacity-40 hover:opacity-90"
                              data-testid={`fx-save-${f.key}`}
                            >
                              Save
                            </button>
                          </div>
                          <p className="text-micro text-muted-foreground mt-1">{f.hint}</p>
                          {!saved && (
                            <p className="text-micro text-muted-foreground mt-1">
                              Not set — the built-in default applies. Saving a value here creates it.
                            </p>
                          )}
                          {saved?.updatedBy && (
                            <p className="text-micro text-muted-foreground mt-1">
                              Last changed by {saved.updatedBy}
                              {saved.updatedAt ? ` · ${formatDate(saved.updatedAt, "MMM d, h:mm a")}` : ""}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* FX revenue + conversion ledger */}
                <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
                  <div className="p-5 border-b border-border/60 flex items-center justify-between flex-wrap gap-3">
                    <div>
                      <h3 className="font-bold">FX Conversions</h3>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Rates shown are the rates each conversion executed at, not the current rate.
                      </p>
                    </div>
                    {fxConversions?.totals && (
                      <div className="flex gap-5 text-right">
                        <div>
                          <p className="text-micro font-bold text-muted-foreground uppercase">Converted</p>
                          <p className="text-sm font-bold tabular-nums">₦{fxConversions.totals.ngnConverted.toLocaleString("en-NG")}</p>
                        </div>
                        <div>
                          <p className="text-micro font-bold text-muted-foreground uppercase">Credited</p>
                          <p className="text-sm font-bold tabular-nums">${fxConversions.totals.usdCredited.toFixed(2)}</p>
                        </div>
                        <div>
                          <p className="text-micro font-bold text-success uppercase">FX Revenue</p>
                          <p className="text-sm font-bold tabular-nums text-success" data-testid="fx-total-revenue">
                            ₦{fxConversions.totals.fxSpreadNgn.toLocaleString("en-NG")}
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                  {fxConversionsLoading ? (
                    <p className="p-5 text-sm text-muted-foreground">Loading conversions…</p>
                  ) : !fxConversions?.conversions?.length ? (
                    <p className="p-5 text-sm text-muted-foreground">
                      No FX conversions recorded yet. Conversions made before the rate snapshot was added are not listed,
                      because the rate they used was never stored.
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-muted/40">
                          <tr className="text-left">
                            {["Customer", "NGN", "USD", "Rate", "Spread", "Status", "When", "Reference"].map((h) => (
                              <th key={h} className="px-4 py-2.5 text-micro font-bold text-muted-foreground uppercase tracking-wide whitespace-nowrap">{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border/40">
                          {fxConversions.conversions.map((c) => (
                            <tr key={c.id} data-testid={`fx-conversion-${c.id}`}>
                              <td className="px-4 py-2.5">
                                <p className="font-medium truncate max-w-[160px]">{c.customer}</p>
                                {c.email && <p className="text-micro text-muted-foreground truncate max-w-[160px]">{c.email}</p>}
                              </td>
                              <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">
                                ₦{c.amountNgn ? parseFloat(c.amountNgn).toLocaleString("en-NG") : "—"}
                              </td>
                              <td className="px-4 py-2.5 tabular-nums font-semibold whitespace-nowrap">${parseFloat(c.amountUsd).toFixed(2)}</td>
                              <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">
                                {c.fxRate ? `₦${parseFloat(c.fxRate).toFixed(2)}` : "—"}
                                {c.fxMarkupRate && (
                                  <span className="text-micro text-muted-foreground block">
                                    {(parseFloat(c.fxMarkupRate) * 100).toFixed(2)}% spread
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-2.5 tabular-nums text-success whitespace-nowrap">
                                {c.fxSpreadNgn ? `₦${parseFloat(c.fxSpreadNgn).toLocaleString("en-NG")}` : "—"}
                              </td>
                              <td className="px-4 py-2.5">
                                <span className={`text-micro font-bold px-2 py-0.5 rounded-full ${c.status === "SUCCESS" ? "bg-success-surface text-success" : "bg-destructive-surface text-destructive"}`}>
                                  {c.status}
                                </span>
                              </td>
                              <td className="px-4 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                                {c.createdAt ? formatDate(c.createdAt, "MMM d, h:mm a") : "—"}
                              </td>
                              <td className="px-4 py-2.5 text-micro font-mono text-muted-foreground whitespace-nowrap">{c.reference}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {tab === "pricing" && isSuperAdmin && (
          <div className="space-y-6">
            <div>
              <h2 className="text-lg font-bold text-foreground">Pricing & Referrals</h2>
              <p className="text-sm text-muted-foreground">Manage dynamic transfer fee tiers and the referral reward program.</p>
            </div>

            {/*
              Referral programme overview.

              An earlier version of these cards read `referralData.tokensAwarded` and
              `referralData.budgetCap`, which `GET /api/admin/referrals` does not return —
              so they always showed 0 and a hardcoded cap. They are back, now bound to
              `referralData.summary` (the server-computed `getReferralSummary`), so every
              figure here is real: earned/paid counts, naira outstanding and credited, the
              live reward amount, and the true budget spent against its cap. Every value
              carries an explicit text colour so it cannot inherit its way to invisible.
            */}
            {(() => {
              const s = referralData?.summary;
              const cap = Number(s?.budgetCapNgn ?? 0);
              const spent = Number(s?.budgetSpentNgn ?? 0);
              const pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;
              const on = s?.programmeEnabled !== false;
              return (
                <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1 space-y-4" data-testid="referral-overview">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Gift className="w-4 h-4 text-primary" />
                      <h3 className="font-bold text-foreground">Referral Programme</h3>
                    </div>
                    <span className={`shrink-0 text-micro font-bold px-2.5 py-1 rounded-full ${on ? "bg-emerald-500/15 text-emerald-600" : "bg-muted text-muted-foreground"}`}>
                      {on ? "ON" : "OFF"}
                    </span>
                  </div>

                  {/*
                    ── THE FIGURE IS SIZED FOR THE NARROWEST CARD IT LIVES IN ──────────
                    
                    Reported with a screenshot: "₦1,000,000" in the Budget left card ran past the card's
                    right edge on a phone. These are `grid-cols-2` on mobile, so each card is roughly
                    half the viewport less padding — about 160pt — and a ten-character figure at
                    `text-2xl` with `tabular-nums` (which makes every digit the width of the widest one)
                    simply does not fit.
                    
                    `text-lg` until `sm`, and all four are changed together because they are read as a
                    set: shrinking only the one that overflowed today would leave them mismatched and
                    would break again at ₦10,000,000. `whitespace-nowrap` because a money figure broken
                    across two lines is worse than a smaller one — "₦1,000," above "000" is not a number
                    anybody can read at a glance.
                  */}
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="rounded-xl bg-muted/40 border border-border/50 p-4">
                      <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Awaiting payout</p>
                      <p className="text-lg sm:text-2xl font-bold text-foreground tabular-nums leading-none whitespace-nowrap">{s?.counts?.earned ?? 0}</p>
                      <p className="text-micro text-amber-600 mt-1">₦{Number(s?.outstandingNgn ?? 0).toLocaleString()} owed</p>
                    </div>
                    <div className="rounded-xl bg-muted/40 border border-border/50 p-4">
                      <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Paid</p>
                      <p className="text-lg sm:text-2xl font-bold text-foreground tabular-nums leading-none whitespace-nowrap">{s?.counts?.paid ?? 0}</p>
                      <p className="text-micro text-emerald-600 mt-1">₦{Number(s?.totalPaidNgn ?? 0).toLocaleString()} credited</p>
                    </div>
                    <div className="rounded-xl bg-muted/40 border border-border/50 p-4">
                      <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Reward per side</p>
                      <p className="text-lg sm:text-2xl font-bold text-foreground tabular-nums leading-none whitespace-nowrap">₦{Number(s?.rewardPerSideNgn ?? 0).toLocaleString()}</p>
                      <p className="text-micro text-muted-foreground mt-1">Friend funds ₦{Number(s?.fundingThresholdNgn ?? 0).toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl bg-muted/40 border border-border/50 p-4">
                      <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-1">Budget left</p>
                      <p className="text-lg sm:text-2xl font-bold text-foreground tabular-nums leading-none whitespace-nowrap">₦{Number(s?.budgetRemainingNgn ?? 0).toLocaleString()}</p>
                      <p className="text-micro text-muted-foreground mt-1">of ₦{cap.toLocaleString()} cap</p>
                    </div>
                  </div>

                  {/* Budget consumed — a real bar from spent/cap, not a hardcoded denominator. */}
                  <div>
                    <div className="flex items-center justify-between text-micro text-muted-foreground mb-1.5">
                      <span>Budget used</span>
                      <span className="tabular-nums">₦{spent.toLocaleString()} / ₦{cap.toLocaleString()} ({pct}%)</span>
                    </div>
                    <div className="h-2 rounded-full bg-muted overflow-hidden">
                      <div
                        className={`h-full rounded-full ${pct >= 90 ? "bg-destructive" : pct >= 70 ? "bg-amber-500" : "bg-primary"}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>

                  <p className="text-micro text-muted-foreground">
                    Switch the programme on/off and edit the reward, funding threshold and budget on the{" "}
                    <button onClick={() => navigateToTab("referrals")} className="font-semibold text-primary hover:underline">Referrals</button>{" "}
                    tab, where payouts are also approved.
                  </p>
                </div>
              );
            })()}

            {/* Pricing Tiers */}
            <div className="bg-card border border-border/60 rounded-2xl overflow-hidden shadow-e1">
              <div className="p-5 border-b border-border/60 flex items-center justify-between">
                <div>
                  <h3 className="font-bold">Transfer Pricing Brackets</h3>
                  {/*
                    Says what these are AND what they are not. The previous heading, "Transfer Fee
                    Tiers", read as customer tiers — as though a bracket described the sender rather
                    than the amount. It does not: the only question a bracket answers is how much is
                    being sent, and therefore which price applies.
                  */}
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Fixed amount brackets — enter the price you charge for each. These are
                    <span className="font-semibold"> amount brackets, not customer tiers</span>: the bracket is chosen
                    by how much is being sent, nothing about the sender.
                  </p>
                </div>
                <button
                  onClick={() => { setShowTierForm(true); setEditingTier(null); setTierForm({ label: "", minAmount: "", maxAmount: "", standardFee: "", tokenFee: "", sortOrder: "0", isActive: true }); }}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-border text-xs font-semibold hover:bg-muted"
                  title="The five standard brackets are already configured. Only add one if the business genuinely needs a different amount range."
                >
                  <PlusCircle className="w-3.5 h-3.5" /> Add bracket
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
                    {/*
                      There is no Token Fee field any more, and that is deliberate.
                      It is the price a redeemed free-transfer token charges, whose whole purpose is
                      break-even — so it IS the 9PSB cost for the bracket, and the server derives it.
                      As a form field it was the one operators found confusing, and it was also the one
                      that could be typed into a loss (a ₦25 token fee once sat on a band reaching
                      ₦50,000, where 9PSB charge ₦40).
                    */}
                    <div>
                      <label className="text-micro font-bold text-muted-foreground uppercase">Sort Order</label>
                      <input type="number" value={tierForm.sortOrder} onChange={e => setTierForm(f => ({ ...f, sortOrder: e.target.value }))} className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40" />
                      <p className="text-micro text-muted-foreground mt-1">The position this tier shows in the list (lowest number first). It only affects ordering/display, not which tier a transfer falls into — that's decided by the amount range.</p>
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
                        // No tokenFee: the server derives it from the bracket's provider cost.
                        const payload = { label: tierForm.label, minAmount: parseFloat(tierForm.minAmount), maxAmount: tierForm.maxAmount ? parseFloat(tierForm.maxAmount) : null, standardFee: parseFloat(tierForm.standardFee), sortOrder: parseInt(tierForm.sortOrder), isActive: tierForm.isActive };
                        if (editingTier) updateTierMutation.mutate({ id: editingTier.id, data: payload });
                        else createTierMutation.mutate(payload);
                      }}
                      className="px-4 py-2 rounded-xl bg-primary-fill text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-50"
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
                  {/*
                    ── EACH ROW STACKS ON A NARROW SCREEN ──────────────────────────────
                    Reported with a screenshot taken on a phone: the bracket label had collapsed to
                    one word per line ("₦0 –" / "₦9,999") and collided with the range beneath it,
                    while the price control kept its full width. The row was `flex items-center` with
                    no breakpoint, so the label column — `flex-1 min-w-0` — was the only thing that
                    could give, and the admin console is genuinely used on a handset.

                    `flex-col` until `sm`, so on a phone the bracket sits on its own line above a
                    full-width price control and nothing has to wrap at all.

                    The separate range line under the label is also GONE: the label IS the range now
                    ("₦0 – ₦9,999"), so it printed the same figures a second time using the stored
                    `.99` bounds, which read as a different and slightly wrong number. That
                    duplication was most of what made this list look garbled. The exact bounds are
                    still where they matter — the API returns them and the edit form shows them.
                  */}
                  {pricingTiers.map((tier: any) => (
                    <div key={tier.id} className="flex flex-col sm:flex-row sm:items-center gap-3 p-4 hover:bg-muted/20 transition-colors">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-sm">{tier.label}</span>
                          {!tier.isActive && <span className="text-micro bg-muted text-muted-foreground px-1.5 py-0.5 rounded-full font-bold">Inactive</span>}
                        </div>
                      </div>
                      {/*
                        The price, editable where it is read.
                        This is the one thing the operator sets per bracket, so it is an input on the
                        row rather than something reached by opening a form that also exposes the
                        boundaries — the boundaries are fixed, and a form that invites editing them is
                        how gaps and overlaps get introduced.
                      */}
                      <div className="flex items-center gap-2 sm:shrink-0">
                        <div className="w-full sm:w-auto sm:text-right">
                          <label className="text-micro font-bold text-muted-foreground uppercase block">Your price (₦)</label>
                          <div className="flex items-center gap-1.5 mt-1">
                            <input
                              type="number"
                              value={bracketPrice[tier.id] ?? String(parseFloat(tier.standardFee))}
                              onChange={e => setBracketPrice(p => ({ ...p, [tier.id]: e.target.value }))}
                              className="flex-1 sm:flex-none sm:w-24 h-9 rounded-lg border border-input bg-background px-2 text-sm text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-ring/40"
                              data-testid={`input-bracket-price-${tier.id}`}
                            />
                            <button
                              disabled={
                                updateTierMutation.isPending ||
                                bracketPrice[tier.id] === undefined ||
                                bracketPrice[tier.id] === String(parseFloat(tier.standardFee))
                              }
                              onClick={() => updateTierMutation.mutate({
                                id: tier.id,
                                // Only the price. The bracket's range is not the operator's to change here.
                                data: { standardFee: parseFloat(bracketPrice[tier.id]!) },
                              })}
                              className="px-3 h-9 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-40"
                              data-testid={`btn-save-bracket-price-${tier.id}`}
                            >
                              Save
                            </button>
                          </div>
                          {/*
                            What 9PSB take from this bracket, stated next to the price being set. The
                            server refuses a price below it, but an operator should be able to see the
                            floor before they hit it rather than discovering it as a rejection.
                          */}
                          {/* `whitespace-nowrap` so this never breaks into "you keep ₦" / "40" — the
                              wrap that made the previous screenshot look like two collided sentences. */}
                          <p className="text-micro text-muted-foreground mt-1 whitespace-nowrap">
                            9PSB cost ₦{parseFloat(tier.tokenFee).toLocaleString()} · you keep ₦{Math.max(0, parseFloat(tier.standardFee) - parseFloat(tier.tokenFee)).toLocaleString()}
                          </p>
                        </div>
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
                className="mt-3 px-4 py-2 rounded-xl bg-primary-fill text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-50"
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

        {/* ── Referrals Tab ─────────────────────────────────────────────────
          * Everyone who registered with someone's referral code, the ₦500-a-side
          * cash rewards they generated, and the two-step control over when that
          * money actually moves.
          */}
        {tab === "referrals" && (
          <TabErrorBoundary label="Referrals">
            <div className="space-y-4" data-testid="admin-referrals-tab">
              <div>
                <h2 className="text-xl font-bold">Referrals</h2>
                <p className="text-sm text-muted-foreground">
                  Everyone who signed up with a referral code, and the cash rewards owed to each side.
                  Nothing is credited until it is approved here — or until auto-payout is switched on.
                </p>
              </div>

              {/* ── Summary ── */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                {[
                  { label: "Awaiting payout", value: String(referralSummary?.counts?.earned ?? 0), sub: `₦${Number(referralSummary?.outstandingNgn ?? 0).toLocaleString()} owed`, tone: "text-amber-400" },
                  { label: "Paid", value: String(referralSummary?.counts?.paid ?? 0), sub: `₦${Number(referralSummary?.totalPaidNgn ?? 0).toLocaleString()} credited`, tone: "text-emerald-400" },
                  { label: "Reward per side", value: `₦${Number(referralSummary?.rewardPerSideNgn ?? 0).toLocaleString()}`, sub: `Friend must fund ₦${Number(referralSummary?.fundingThresholdNgn ?? 0).toLocaleString()}`, tone: "text-foreground" },
                  { label: "Budget remaining", value: `₦${Number(referralSummary?.budgetRemainingNgn ?? 0).toLocaleString()}`, sub: `of ₦${Number(referralSummary?.budgetCapNgn ?? 0).toLocaleString()} cap`, tone: "text-foreground" },
                ].map((card) => (
                  <div key={card.label} className="bg-card border border-border/60 rounded-2xl p-4">
                    <p className="text-micro text-muted-foreground">{card.label}</p>
                    <p className={`text-xl font-bold mt-1 ${card.tone}`}>{card.value}</p>
                    <p className="text-micro text-muted-foreground mt-0.5">{card.sub}</p>
                  </div>
                ))}
              </div>

              {/*
                ── The programme's master switch ──

                Distinct from auto-payout below, and the distinction matters: this decides
                whether there is a promotion at all, while auto-payout only decides whether
                an earned reward waits for approval. OFF stops both halves — nothing new is
                earned and nothing already earned can be paid, by anyone, including the
                batch route and auto-payout.
              */}
              <div
                className={`rounded-2xl p-4 flex items-start justify-between gap-4 border ${
                  referralSummary?.programmeEnabled === false
                    ? "border-destructive/50 bg-destructive/5"
                    : "border-border/60 bg-card"
                }`}
              >
                <div className="min-w-0">
                  <p className="text-sm font-bold">
                    Referral programme
                    <span
                      className={`ml-2 text-micro font-bold px-2 py-0.5 rounded-full ${
                        referralSummary?.programmeEnabled === false
                          ? "bg-destructive/15 text-destructive"
                          : "bg-emerald-500/15 text-emerald-400"
                      }`}
                      data-testid="text-referral-programme-state"
                    >
                      {referralSummary?.programmeEnabled === false ? "OFF" : "ON"}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {referralSummary?.programmeEnabled === false
                      ? "OFF — no new referral earns a reward, and nothing already earned can be paid. Codes still work and who referred whom is still recorded, so switching back on settles anything that qualified in the meantime."
                      : "ON — a referral is credited to both sides once both have verified their BVN and the friend has funded. Nothing is credited until it passes both."}
                  </p>
                  {!isSuperAdmin && (
                    <p className="text-micro text-muted-foreground mt-1">Only a super-admin can change this.</p>
                  )}
                </div>
                <button
                  onClick={() => referralControlMutation.mutate({
                    key: "referral_enabled",
                    value: referralSummary?.programmeEnabled === false ? "true" : "false",
                  })}
                  disabled={!isSuperAdmin || referralControlMutation.isPending}
                  className="shrink-0 disabled:opacity-40"
                  aria-label="Toggle the referral programme"
                  data-testid="toggle-referral-enabled"
                >
                  {referralSummary?.programmeEnabled === false
                    ? <ToggleLeft className="w-10 h-10 text-destructive" />
                    : <ToggleRight className="w-10 h-10 text-emerald-400" />}
                </button>
              </div>

              {/*
                ── Editable amounts ──

                Both are `bank_controls`, so they go through the same super-admin-guarded,
                validated, audit-logged PATCH the toggles use. The reward is frozen onto a
                referral row at the moment it is earned, so changing it here re-prices
                future referrals only — an already-promised reward is never rewritten.
              */}
              <div className="bg-card border border-border/60 rounded-2xl p-4 space-y-3">
                <div>
                  <p className="text-sm font-bold">Amounts</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    A change applies to referrals earned from now on. Rewards already earned keep
                    the amount they were promised.
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  {([
                    {
                      key: "referral_cash_reward_ngn",
                      label: "Reward per side (₦)",
                      hint: "Paid to the referrer AND the friend",
                      current: referralSummary?.rewardPerSideNgn,
                      draft: referralRewardDraft,
                      setDraft: setReferralRewardDraft,
                      testid: "input-referral-reward",
                    },
                    {
                      key: "referral_funding_threshold_ngn",
                      label: "Friend must fund (₦)",
                      hint: "Anti-abuse: below this, nobody earns",
                      current: referralSummary?.fundingThresholdNgn,
                      draft: referralThresholdDraft,
                      setDraft: setReferralThresholdDraft,
                      testid: "input-referral-threshold",
                    },
                    {
                      key: "referral_cash_budget_cap_ngn",
                      label: "Total budget (₦)",
                      hint: "The programme stops paying at this total",
                      current: referralSummary?.budgetCapNgn,
                      draft: referralBudgetDraft,
                      setDraft: setReferralBudgetDraft,
                      testid: "input-referral-budget",
                    },
                  ] as const).map((field) => {
                    const currentText = String(field.current ?? "");
                    const value = field.draft ?? currentText;
                    const dirty = field.draft !== null && field.draft !== currentText;
                    return (
                      <form
                        key={field.key}
                        className="space-y-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!dirty) return;
                          referralControlMutation.mutate(
                            { key: field.key, value: value.trim() },
                            { onSuccess: () => field.setDraft(null) },
                          );
                        }}
                      >
                        <label className="text-micro text-muted-foreground" htmlFor={field.key}>
                          {field.label}
                        </label>
                        <Input
                          id={field.key}
                          value={value}
                          inputMode="numeric"
                          onChange={(e) => field.setDraft(e.target.value.replace(/[^\d.]/g, ""))}
                          disabled={!isSuperAdmin}
                          data-testid={field.testid}
                        />
                        <p className="text-micro text-muted-foreground">{field.hint}</p>
                        {/* Only offered once the value actually differs, so there is no
                            button that silently re-saves the same number. */}
                        {dirty && (
                          <div className="flex gap-2">
                            <Button
                              type="submit"
                              size="sm"
                              disabled={referralControlMutation.isPending}
                              data-testid={`${field.testid}-save`}
                            >
                              Save
                            </Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => field.setDraft(null)}>
                              Cancel
                            </Button>
                          </div>
                        )}
                      </form>
                    );
                  })}
                </div>
              </div>

              {/* ── Auto-payout toggle ── */}
              <div className="bg-card border border-border/60 rounded-2xl p-4 flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm font-bold">Automatic payout</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {referralSummary?.autoPayoutEnabled
                      ? "ON — a reward is credited to both wallets the moment the friend qualifies. No approval step."
                      : "OFF — every reward waits here for approval. Money never moves unattended."}
                  </p>
                  {!isSuperAdmin && (
                    <p className="text-micro text-muted-foreground mt-1">Only a super-admin can change this.</p>
                  )}
                </div>
                <button
                  onClick={() => referralControlMutation.mutate({
                    key: "referral_auto_payout",
                    value: referralSummary?.autoPayoutEnabled ? "false" : "true",
                  })}
                  disabled={!isSuperAdmin || referralControlMutation.isPending}
                  className="shrink-0 disabled:opacity-40"
                  aria-label="Toggle automatic referral payout"
                  data-testid="toggle-referral-auto-payout"
                >
                  {referralSummary?.autoPayoutEnabled
                    ? <ToggleRight className="w-10 h-10 text-emerald-400" />
                    : <ToggleLeft className="w-10 h-10 text-muted-foreground" />}
                </button>
              </div>

              {/* ── Code search ── */}
              <div className="bg-card border border-border/60 rounded-2xl p-4 space-y-3">
                <div>
                  <p className="text-sm font-bold">Find a referral code's owner</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Type a code to see whose it is and everyone who registered with it.
                  </p>
                </div>
                <form
                  className="flex gap-2"
                  onSubmit={(e) => { e.preventDefault(); setReferralCodeSubmitted(referralCodeQuery.trim().toUpperCase()); }}
                >
                  <Input
                    value={referralCodeQuery}
                    onChange={(e) => setReferralCodeQuery(e.target.value.toUpperCase())}
                    placeholder="e.g. PP7X9K2M"
                    className="font-mono tracking-widest"
                    data-testid="input-referral-code-search"
                  />
                  <Button type="submit" disabled={!referralCodeQuery.trim()} data-testid="button-referral-code-search">
                    <Search className="w-4 h-4 mr-1.5" /> Search
                  </Button>
                </form>

                {referralSearchLoading && referralCodeSubmitted && <Skeleton className="h-20 rounded-xl" />}
                {referralSearchError && (
                  <p className="text-xs text-destructive" data-testid="text-referral-search-error">
                    {(referralSearchError as Error).message}
                  </p>
                )}
                {referralCodeResult?.owner && (
                  <div className="rounded-xl bg-muted/40 border border-border/40 p-3" data-testid="referral-search-result">
                    <p className="text-sm font-bold" data-testid="text-referral-owner-name">
                      {referralCodeResult.owner.name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {referralCodeResult.owner.email} · Code {referralCodeResult.owner.referralCode}
                    </p>
                    <p className="text-micro text-muted-foreground mt-1.5">
                      {referralCodeResult.signups.length} signup{referralCodeResult.signups.length === 1 ? "" : "s"} ·{" "}
                      {referralCodeResult.counts.earned} awaiting payout · {referralCodeResult.counts.paid} paid ·{" "}
                      {referralCodeResult.counts.pending} not yet qualified
                    </p>
                    {referralCodeResult.signups.length > 0 && (
                      <div className="mt-2 divide-y divide-border/40">
                        {referralCodeResult.signups.map((s: any) => (
                          <div key={s.id} className="py-1.5 flex items-center justify-between gap-2">
                            <span className="text-xs truncate">
                              {[s.referee_first, s.referee_last].filter(Boolean).join(" ") || s.referee_email}
                              <span className="text-muted-foreground"> · {s.referee_email}</span>
                            </span>
                            <span className="text-micro font-bold px-2 py-0.5 rounded-full bg-muted shrink-0">
                              {s.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* ── Queue ── */}
              <div className="flex flex-wrap items-center gap-2">
                {["earned", "pending", "paid", "rejected", "completed", "all"].map((s) => (
                  <button
                    key={s}
                    onClick={() => setReferralStatusFilter(s)}
                    className={`text-xs font-bold px-3 py-1.5 rounded-full border transition-colors ${
                      referralStatusFilter === s
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-card text-muted-foreground border-border/60 hover:text-foreground"
                    }`}
                    data-testid={`filter-referral-${s}`}
                  >
                    {s === "completed" ? "legacy (tokens)" : s === "earned" ? "awaiting payout" : s}
                  </button>
                ))}
                {referralStatusFilter === "earned" && (referralQueue?.referrals ?? []).length > 0 && (
                  <Button
                    size="sm"
                    className="ml-auto"
                    disabled={approveReferralBatchMutation.isPending}
                    onClick={() => approveReferralBatchMutation.mutate(
                      (referralQueue?.referrals ?? []).map((r: any) => r.id),
                    )}
                    data-testid="button-referral-approve-all"
                  >
                    {approveReferralBatchMutation.isPending
                      ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                      : <CheckSquare className="w-4 h-4 mr-1.5" />}
                    Approve all {(referralQueue?.referrals ?? []).length}
                  </Button>
                )}
              </div>

              {referralQueueLoading ? (
                <div className="space-y-2">{[...Array(6)].map((_, i) => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
              ) : (referralQueue?.referrals ?? []).length === 0 ? (
                <div className="text-center py-12 text-muted-foreground">
                  <Gift className="w-10 h-10 mx-auto mb-2 opacity-30" />
                  <p className="text-sm" data-testid="text-referrals-empty">
                    No referrals with this status.
                  </p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {(referralQueue?.referrals ?? []).map((r: any) => {
                    const perSide = Number(r.referrer_reward_ngn ?? 0);
                    const statusTone =
                      r.status === "paid" ? "bg-emerald-500/15 text-emerald-400"
                      : r.status === "earned" ? "bg-amber-500/15 text-amber-400"
                      : r.status === "rejected" ? "bg-rose-500/15 text-rose-400"
                      : "bg-muted text-muted-foreground";
                    return (
                      <div
                        key={r.id}
                        className="bg-card border border-border/50 rounded-xl px-4 py-3 flex flex-wrap items-center gap-3"
                        data-testid={`referral-row-${r.id}`}
                      >
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold truncate">
                            {[r.referrer_first, r.referrer_last].filter(Boolean).join(" ") || r.referrer_email}
                            <span className="text-muted-foreground font-normal"> → </span>
                            {[r.referee_first, r.referee_last].filter(Boolean).join(" ") || r.referee_email}
                          </p>
                          <p className="text-micro text-muted-foreground truncate">
                            {r.referrer_email} · Code {r.referral_code} · joined{" "}
                            {r.created_at ? formatDate(r.created_at, "MMM d, yyyy") : "—"}
                            {r.rejection_reason ? ` · rejected: ${r.rejection_reason}` : ""}
                          </p>
                        </div>

                        <div className="text-right shrink-0">
                          {r.status === "completed" ? (
                            <p className="text-xs text-muted-foreground">
                              {r.tokens_awarded} free transfer{r.tokens_awarded === 1 ? "" : "s"} (old scheme)
                            </p>
                          ) : (
                            <p className="text-sm font-bold">₦{perSide.toLocaleString()} <span className="text-micro font-normal text-muted-foreground">each side</span></p>
                          )}
                        </div>

                        <span className={`text-micro font-bold px-2 py-0.5 rounded-full shrink-0 ${statusTone}`} data-testid={`referral-status-${r.id}`}>
                          {r.status === "completed" ? "legacy settled" : r.status}
                        </span>

                        {(r.status === "earned" || r.status === "pending") && (
                          <div className="flex gap-1.5 shrink-0">
                            {r.status === "earned" && (
                              <Button
                                size="sm"
                                disabled={approveReferralMutation.isPending}
                                onClick={() => approveReferralMutation.mutate(r.id)}
                                data-testid={`button-referral-approve-${r.id}`}
                              >
                                Approve
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => { setReferralRejectId(r.id); setReferralRejectReason(""); }}
                              data-testid={`button-referral-reject-${r.id}`}
                            >
                              Reject
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Rejection reason prompt — a reason is mandatory server-side. */}
              {/* eslint-disable-next-line -- placed with the referrals dialogs; see reveal dialog below the users tab */}
              <AlertDialog open={referralRejectId !== null} onOpenChange={(open) => { if (!open) setReferralRejectId(null); }}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Reject this referral?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Nothing will be credited to either party. The reason is recorded in the audit trail.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <Input
                    value={referralRejectReason}
                    onChange={(e) => setReferralRejectReason(e.target.value)}
                    placeholder="Why is this being rejected?"
                    data-testid="input-referral-reject-reason"
                  />
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      disabled={!referralRejectReason.trim() || rejectReferralMutation.isPending}
                      onClick={() => {
                        if (referralRejectId !== null && referralRejectReason.trim()) {
                          rejectReferralMutation.mutate({ id: referralRejectId, reason: referralRejectReason.trim() });
                        }
                      }}
                      data-testid="button-referral-reject-confirm"
                    >
                      Reject
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </TabErrorBoundary>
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
          <div className="space-y-6">
            <TabErrorBoundary label="KYC Review">
              <KycReviewPanel
                pendingKyc={pendingKyc}
                onRefresh={() => queryClient.invalidateQueries({ queryKey: ["/api/admin/kyc/pending"] })}
                isSuperAdmin={isSuperAdmin}
              />
            </TabErrorBoundary>
          </div>
        )}

        {tab === "profile-changes" && (
          <div className="space-y-4">
            <div>
              <h2 className="text-xl font-bold">Personal Detail Requests</h2>
              <p className="text-sm text-muted-foreground">
                Customers asking to correct their own name or details. The exact before-and-after is on
                every row, and approving applies those values and only those.
              </p>
            </div>
            <TabErrorBoundary label="Personal Detail Requests">
              <ProfileChangeQueue active={tab === "profile-changes"} />
            </TabErrorBoundary>
          </div>
        )}

        {tab === "bill-reconciliation" && (
          <div className="space-y-4">
            <div>
              <h2 className="text-xl font-bold">Bill Reconciliation</h2>
              <p className="text-sm text-muted-foreground">
                Bills where the provider never gave a definitive result, and bills where our records and
                the provider's disagree. Nothing on this screen moves money.
              </p>
            </div>
            <TabErrorBoundary label="Bill Reconciliation">
              <BillReconciliationQueue active={tab === "bill-reconciliation"} />
            </TabErrorBoundary>
          </div>
        )}

        {tab === "limit-upgrades" && (
          <div className="space-y-4">
            <div>
              <h2 className="text-xl font-bold">Limit Upgrade Requests</h2>
              <p className="text-sm text-muted-foreground">
                Tier 3 customers applying for Premium VIP limits — ₦5,000,000 daily and no maximum
                balance. Review the proof of address against the account's own history.
              </p>
            </div>
            <TabErrorBoundary label="Limit Upgrade Requests">
              <LimitUpgradeQueue active={tab === "limit-upgrades"} />
            </TabErrorBoundary>
          </div>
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
                      <p className="text-micro text-muted-foreground shrink-0 whitespace-nowrap">{formatDate(trail.createdAt, "MMM d HH:mm")}</p>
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

      {/*
        Record-only reconciliation for a stuck pending transfer. Its own dialog because it
        demands more than a yes/no: a typed audit reason and an explicit acknowledgement that
        the transfer failed AND the customer was already made whole. Both are also enforced by
        the server. The copy states plainly that no money moves.
      */}
      <AlertDialog
        open={resolveTransfer !== null}
        onOpenChange={(o) => { if (!o) { setResolveTransfer(null); setResolveReason(""); setResolveAck(false); } }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Mark transfer failed — already refunded elsewhere</AlertDialogTitle>
            <AlertDialogDescription>
              This is a <strong>record-only reconciliation</strong> for a stuck pending transfer. It marks the
              transfer <strong>failed / refunded</strong> so it leaves the review queue. It does <strong>not</strong> move
              any money — no wallet credit, no refund, no provider call. Use it only when the transfer genuinely
              failed and the customer has already been made whole another way.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3">
            {resolveTransfer && (
              <div className="rounded-lg bg-muted/50 p-3 text-sm" data-testid="resolve-transfer-summary">
                <p className="font-semibold">{resolveTransfer.name || "Transfer"}</p>
                {typeof resolveTransfer.amount === "number" && (
                  <p className="text-xs text-muted-foreground">{nairaExact(resolveTransfer.amount)}</p>
                )}
              </div>
            )}
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={resolveAck}
                onChange={(e) => setResolveAck(e.target.checked)}
                className="mt-0.5 w-4 h-4"
                data-testid="resolve-transfer-ack"
              />
              <span>
                I confirm this transfer <strong>failed</strong> and the customer has <strong>already been
                refunded / made whole</strong> by another route. No money will be moved by this action.
              </span>
            </label>
            <Input
              placeholder="Audit reason (required, min 5 chars) — e.g. refunded via manual credit 10 Sep, ref …"
              value={resolveReason}
              onChange={(e) => setResolveReason(e.target.value)}
              className="text-sm"
              data-testid="resolve-transfer-reason"
            />
          </div>
          <div className="flex gap-3 justify-end">
            <AlertDialogCancel asChild>
              <Button variant="outline" size="sm">Cancel</Button>
            </AlertDialogCancel>
            <Button
              size="sm"
              variant="destructive"
              disabled={!resolveAck || resolveReason.trim().length < 5 || resolveTransferMut.isPending}
              onClick={() => resolveTransfer && resolveTransferMut.mutate({ id: resolveTransfer.id, reason: resolveReason })}
              data-testid="resolve-transfer-confirm"
            >
              {resolveTransferMut.isPending ? "Reconciling…" : "Mark failed (no money moves)"}
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>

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


