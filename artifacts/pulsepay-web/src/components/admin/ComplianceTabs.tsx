import React, { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import {
  ShieldAlert, RefreshCw, AlertTriangle, CheckCircle2,
  XCircle, Download, FileText, Upload, Eye, Loader2,
  AlertOctagon, Shield, Activity, Database, Clock,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";

function RiskBadge({ rating }: { rating: string }) {
  const styles: Record<string, string> = {
    LOW: "bg-success-surface text-success",
    MEDIUM: "bg-pending-surface text-pending",
    HIGH: "bg-warning-surface text-warning",
    BLOCKED: "bg-destructive-surface text-destructive",
  };
  return (
    <span className={`text-micro px-2 py-0.5 rounded-full font-bold uppercase ${styles[rating] ?? "bg-muted text-muted-foreground"}`}>
      {rating}
    </span>
  );
}

function SeverityBadge({ severity }: { severity: string }) {
  const styles: Record<string, string> = {
    INFO: "bg-info-surface text-info",
    WARNING: "bg-warning-surface text-warning",
    CRITICAL: "bg-destructive-surface text-destructive animate-pulse",
  };
  return (
    <span className={`text-micro px-2 py-0.5 rounded-full font-bold uppercase ${styles[severity] ?? "bg-muted text-muted-foreground"}`}>
      {severity}
    </span>
  );
}

function KycStatusBadge({ status }: { status: string | null }) {
  if (!status) return <span className="text-micro text-muted-foreground">—</span>;
  const styles: Record<string, string> = {
    VERIFIED: "text-success",
    APPROVED: "text-success",
    PASSED: "text-success",
    PENDING: "text-warning",
    PENDING_REVIEW: "text-warning",
    FAILED: "text-destructive",
    REJECTED: "text-destructive",
    BLOCKED: "text-destructive",
  };
  return (
    <span className={`text-micro font-semibold ${styles[status.toUpperCase()] ?? "text-muted-foreground"}`}>
      {status}
    </span>
  );
}

export function ComplianceTab({ canAct }: { canAct: boolean }) {
  const { toast } = useToast();
  const [page, setPage] = useState(1);
  const [overrideUserId, setOverrideUserId] = useState<string | null>(null);
  const [overrideRating, setOverrideRating] = useState("MEDIUM");
  const [overrideReason, setOverrideReason] = useState("");
  const [overrideSaving, setOverrideSaving] = useState(false);
  const [lockTarget, setLockTarget] = useState<{ id: string; name: string; locked: boolean } | null>(null);
  const [lockReason, setLockReason] = useState("");
  const [lockSaving, setLockSaving] = useState(false);

  const { data, isLoading, refetch } = useQuery<any>({
    queryKey: ["/api/admin/compliance/users", page],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/compliance/users?page=${page}&limit=20`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load compliance users");
      return r.json();
    },
    refetchInterval: 60_000,
  });

  const handleOverride = async () => {
    if (!overrideUserId || !overrideReason.trim()) {
      toast({ title: "Reason required", variant: "destructive" });
      return;
    }
    setOverrideSaving(true);
    try {
      const r = await apiRequest("PATCH", `/api/admin/compliance/users/${overrideUserId}/override`, {
        riskRating: overrideRating,
        reason: overrideReason,
      });
      const body = await r.json();
      toast({ title: `Risk rating set to ${overrideRating}`, description: body.effect ?? "Recorded." });
      setOverrideUserId(null);
      setOverrideReason("");
      refetch();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/compliance/users"] });
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally {
      setOverrideSaving(false);
    }
  };

  /*
   * Lock = Post No Debit. Money-out is refused on every payment route, the customer's cards are
   * frozen, money can still come in. Lifting it needs a second approver (dual control), so the
   * unlock may come back as "sent for approval" rather than done.
   */
  const handleLock = async () => {
    if (!lockTarget) return;
    if (lockReason.trim().length < 8) {
      toast({ title: "Reason required", description: "At least 8 characters.", variant: "destructive" });
      return;
    }
    setLockSaving(true);
    const send = (extra: Record<string, unknown> = {}) =>
      apiRequest("PATCH", `/api/admin/users/${lockTarget.id}/pnd`, {
        restricted: !lockTarget.locked,
        reason: lockReason.trim(),
        ...extra,
      });
    try {
      let r: Response;
      try {
        r = await send();
      } catch (e: any) {
        // Lifting PND needs a second approver. With nobody else eligible, the server asks the
        // officer to accept acting alone; that choice is recorded against them.
        if (e?.code !== "DUAL_CONTROL_SOLE_ADMINISTRATOR") throw e;
        const ok = window.confirm(
          "Unlocking normally needs a second approver, and there is no other eligible approver right now.\n\n" +
            "Unlock on your own authority? This is recorded against your name and Staff ID.",
        );
        if (!ok) throw new Error("Not unlocked.");
        r = await send({ emergencyOverride: true, dualControlReason: lockReason.trim() });
      }
      const body = await r.json().catch(() => ({}));
      if (r.status === 202 || body?.pendingActionId || body?.status === "PENDING_APPROVAL") {
        toast({ title: "Sent for approval", description: "Unlocking needs a second approver. It is now in Pending approvals." });
      } else {
        toast({
          title: lockTarget.locked ? "Account unlocked" : "Account locked",
          description: lockTarget.locked
            ? "Post No Debit lifted. Frozen cards are unfrozen."
            : `Money-out is now refused and ${body?.cardsAffected ?? 0} card(s) were frozen. Money can still come in.`,
        });
      }
      setLockTarget(null);
      setLockReason("");
      queryClient.invalidateQueries({ queryKey: ["/api/admin/compliance/users"] });
      refetch();
    } catch (e: any) {
      toast({ title: "Not changed", description: e.message, variant: "destructive" });
    } finally {
      setLockSaving(false);
    }
  };

  const users = data?.users ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.ceil(total / 20);

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold">Compliance Overview</h2>
          <p className="text-sm text-muted-foreground">Unified KYC status, risk ratings and manual override controls.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => refetch()} className="gap-1.5">
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </Button>
      </div>

      {}
      {data?.summary && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { label: "Total Users", value: total, color: "text-foreground", bg: "bg-card" },
            { label: "HIGH Risk", value: data.summary.high ?? 0, color: "text-warning", bg: "bg-warning-surface" },
            { label: "BLOCKED", value: data.summary.blocked ?? 0, color: "text-destructive", bg: "bg-destructive-surface" },
            { label: "Avg Failed Checks", value: (data.summary.avgFailed ?? 0).toFixed(1), color: "text-warning", bg: "bg-warning-surface" },
          ].map(({ label, value, color, bg }) => (
            <div key={label} className={`${bg} border border-border/60 rounded-2xl p-4`}>
              <p className={`text-2xl font-bold ${color}`}>{value}</p>
              <p className="text-xs text-muted-foreground mt-0.5">{label}</p>
            </div>
          ))}
        </div>
      )}

      {}
      {overrideUserId && (
        <div className="bg-warning-surface border border-warning rounded-2xl p-5 space-y-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-warning" />
            <p className="font-semibold text-sm text-warning">Manual Risk Override</p>
            <button onClick={() => setOverrideUserId(null)} className="ml-auto text-xs text-muted-foreground hover:text-foreground">Cancel</button>
          </div>
          <p className="text-xs text-muted-foreground">User ID: <span className="font-mono">{overrideUserId}</span></p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-micro font-bold text-muted-foreground uppercase">New Risk Rating</label>
              <select
                value={overrideRating}
                onChange={e => setOverrideRating(e.target.value)}
                className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none"
              >
                {["LOW", "MEDIUM", "HIGH", "BLOCKED"].map(r => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-micro font-bold text-muted-foreground uppercase">Reason (required)</label>
              <input
                value={overrideReason}
                onChange={e => setOverrideReason(e.target.value)}
                placeholder="e.g. Manual compliance review"
                className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none"
              />
            </div>
          </div>
          <Button size="sm" onClick={handleOverride} disabled={overrideSaving} className="gap-1.5">
            {overrideSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Shield className="w-3.5 h-3.5" />}
            {overrideSaving ? "Saving…" : "Apply Override"}
          </Button>
        </div>
      )}

      {lockTarget && (
        <div className={`border rounded-2xl p-5 space-y-3 ${lockTarget.locked ? "bg-success-surface border-success" : "bg-destructive-surface border-destructive"}`}>
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4" />
            <p className="font-semibold text-sm">{lockTarget.locked ? "Unlock" : "Lock"} {lockTarget.name}</p>
            <button onClick={() => setLockTarget(null)} className="ml-auto text-xs text-muted-foreground hover:text-foreground">Cancel</button>
          </div>
          <p className="text-xs text-muted-foreground">
            {lockTarget.locked
              ? "Lifts Post No Debit and unfreezes the cards it froze. A second approver must confirm it."
              : "Applies Post No Debit: transfers, bills, card funding and new cards are refused, and the customer's cards are frozen. Money can still be paid in. The customer sees a message asking them to contact support."}
          </p>
          <input
            value={lockReason}
            onChange={e => setLockReason(e.target.value)}
            placeholder="Reason (required, at least 8 characters)"
            className="w-full h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none"
            data-testid="input-compliance-lock-reason"
          />
          <Button size="sm" variant={lockTarget.locked ? "default" : "destructive"} onClick={handleLock} disabled={lockSaving} className="gap-1.5" data-testid="button-compliance-lock-confirm">
            {lockSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Shield className="w-3.5 h-3.5" />}
            {lockSaving ? "Saving…" : lockTarget.locked ? "Unlock account" : "Lock account"}
          </Button>
        </div>
      )}

      {}
      <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border/50 bg-muted/30">
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">User</th>
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">Identity KYC</th>
                {}
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">Card KYC</th>
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">BVN/NIN</th>
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">Tier</th>
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">Risk</th>
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">Failures</th>
                <th className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {isLoading ? (
                [...Array(8)].map((_, i) => (
                  <tr key={i}>
                    {[...Array(8)].map((__, j) => (
                      <td key={j} className="px-4 py-3"><Skeleton className="h-4 rounded" /></td>
                    ))}
                  </tr>
                ))
              ) : users.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center text-muted-foreground text-sm">
                    No compliance records found.
                  </td>
                </tr>
              ) : (
                users.map((u: any) => (
                  <tr key={u.id} className="hover:bg-muted/20 transition-colors">
                    <td className="px-4 py-3">
                      <p className="font-medium text-sm truncate max-w-[140px]">{u.firstName} {u.lastName}</p>
                      <p className="text-micro text-muted-foreground truncate max-w-[140px]">{u.email}</p>
                    </td>
                    <td className="px-4 py-3"><KycStatusBadge status={u.identityStatus} /></td>
                    <td className="px-4 py-3"><KycStatusBadge status={u.cardIssuerStatus} /></td>
                    <td className="px-4 py-3">
                      <div className="flex gap-1">
                        {u.bvnVerified ? (
                          <span className="text-micro font-mono text-success">BVN ✓</span>
                        ) : (
                          <span className="text-micro font-mono text-muted-foreground">BVN —</span>
                        )}
                        {u.ninVerified ? (
                          <span className="text-micro font-mono text-success">NIN ✓</span>
                        ) : (
                          <span className="text-micro font-mono text-muted-foreground">NIN —</span>
                        )}
                      </div>
                      {u.bvnHash && (
                        <p className="text-micro font-mono text-muted-foreground">****{u.bvnHash}</p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-xs font-semibold">T{u.kycTier ?? 0}</span>
                    </td>
                    <td className="px-4 py-3">
                      <RiskBadge rating={u.riskRating ?? "LOW"} />
                      {u.pndRestrictedAt && (
                        <p className="text-micro font-semibold text-destructive mt-1" title={u.pndReason ?? ""}>Locked (PND)</p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`text-xs font-bold ${(u.failedVerificationCount ?? 0) >= 2 ? "text-destructive" : "text-foreground"}`}>
                        {u.failedVerificationCount ?? 0}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {canAct && (
                        <div className="flex gap-3">
                          <button
                            onClick={() => { setOverrideUserId(u.id); setOverrideRating(u.riskRating ?? "MEDIUM"); setOverrideReason(""); }}
                            className="text-micro font-semibold text-primary hover:underline"
                            data-testid={`button-compliance-override-${u.id}`}
                          >
                            Override
                          </button>
                          <button
                            onClick={() => { setLockTarget({ id: u.id, name: `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || u.email, locked: !!u.pndRestrictedAt }); setLockReason(""); }}
                            className={`text-micro font-semibold hover:underline ${u.pndRestrictedAt ? "text-success" : "text-destructive"}`}
                            data-testid={`button-compliance-lock-${u.id}`}
                          >
                            {u.pndRestrictedAt ? "Unlock" : "Lock"}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {totalPages > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-border/50">
            <p className="text-micro text-muted-foreground">{total} users · Page {page} of {totalPages}</p>
            <div className="flex gap-1">
              <Button variant="outline" size="sm" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}>←</Button>
              <Button variant="outline" size="sm" onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages}>→</Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function TxMonitorTab() {
  const { data, isLoading, refetch, dataUpdatedAt } = useQuery<any>({
    queryKey: ["/api/admin/compliance/transactions"],
    refetchInterval: 30_000,
  });

  const { data: alertData } = useQuery<any>({
    queryKey: ["/api/admin/compliance/audit-logs", "WEBHOOK_RECEIVED"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/compliance/audit-logs?actionType=WEBHOOK_RECEIVED&limit=50`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed");
      return r.json();
    },
    refetchInterval: 30_000,
  });

  const recentAlerts = (alertData?.logs ?? []).filter((l: any) => {
    const ts = new Date(l.timestamp);
    return Date.now() - ts.getTime() < 60 * 60 * 1000;
  });

  const txs = data?.transactions ?? [];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-xl font-bold">Transaction Monitoring</h2>
          <p className="text-sm text-muted-foreground">Live ledger with risk flags · refreshes every 30 s</p>
        </div>
        <div className="flex items-center gap-3">
          {recentAlerts.length > 0 && (
            <div className="flex items-center gap-1.5 px-3 py-1.5 bg-warning-surface border border-warning rounded-xl">
              <Activity className="w-3.5 h-3.5 text-warning animate-pulse" />
              <span className="text-xs font-bold text-warning">{recentAlerts.length} webhook alerts (1h)</span>
            </div>
          )}
          {dataUpdatedAt > 0 && (
            <p className="text-micro text-muted-foreground flex items-center gap-1">
              <Clock className="w-3 h-3" /> Updated {formatDate(dataUpdatedAt, "HH:mm:ss")}
            </p>
          )}
          <Button variant="outline" size="sm" onClick={() => refetch()} className="gap-1.5">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {}
      {data?.summary && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { label: "Total Transactions", value: data.summary.total ?? 0, color: "text-foreground" },
            { label: "HIGH Risk", value: data.summary.highRisk ?? 0, color: "text-warning" },
            { label: "BLOCKED Users", value: data.summary.blocked ?? 0, color: "text-destructive" },
            { label: "Volume (₦)", value: `₦${((data.summary.volumeNgn ?? 0) / 1000).toFixed(1)}k`, color: "text-info" },
          ].map(({ label, value, color }) => (
            <div key={label} className="bg-card border border-border/60 rounded-2xl p-4">
              <p className={`text-xl font-bold ${color}`}>{value}</p>
              <p className="text-xs text-muted-foreground mt-0.5">{label}</p>
            </div>
          ))}
        </div>
      )}

      {}
      <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-border/50 flex items-center gap-2">
          <Activity className="w-4 h-4 text-info" />
          <h3 className="font-bold text-sm">Recent Transactions</h3>
          <span className="text-micro px-2 py-0.5 rounded-full bg-info-surface text-info font-semibold ml-auto">30s auto-refresh</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border/50 bg-muted/30">
                {["ID", "User", "Type", "Amount", "Status", "Risk", "Time"].map(h => (
                  <th key={h} className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {isLoading ? (
                [...Array(10)].map((_, i) => (
                  <tr key={i}>
                    {[...Array(7)].map((__, j) => (
                      <td key={j} className="px-4 py-3"><Skeleton className="h-4 rounded" /></td>
                    ))}
                  </tr>
                ))
              ) : txs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-12 text-center text-muted-foreground text-sm">
                    No transactions found.
                  </td>
                </tr>
              ) : (
                txs.map((tx: any) => (
                  <tr key={tx.id} className={`hover:bg-muted/20 transition-colors ${tx.riskRating === "BLOCKED" ? "bg-destructive/50" : tx.riskRating === "HIGH" ? "bg-warning/50" : ""}`}>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">#{tx.id}</td>
                    <td className="px-4 py-3">
                      <p className="text-xs font-medium truncate max-w-[120px]">{tx.userEmail || tx.userId}</p>
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-xs font-medium capitalize">{tx.type}</span>
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-xs font-bold">₦{parseFloat(tx.amount || "0").toLocaleString("en-NG")}</span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`text-micro font-semibold ${tx.status === "completed" ? "text-success" : tx.status === "failed" ? "text-destructive" : "text-warning"}`}>
                        {tx.status}
                      </span>
                    </td>
                    <td className="px-4 py-3"><RiskBadge rating={tx.riskRating ?? "LOW"} /></td>
                    <td className="px-4 py-3">
                      <span className="text-micro text-muted-foreground">
                        {tx.createdAt ? formatDate(tx.createdAt, "MMM d HH:mm") : "—"}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export function DocVaultTab({ isSuperAdmin }: { isSuperAdmin: boolean }) {
  const { toast } = useToast();
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ title: "", category: "AML_CFT", version: "1.0", fileUrl: "", notes: "" });
  const [saving, setSaving] = useState(false);

  const { data, isLoading, refetch } = useQuery<any>({
    queryKey: ["/api/admin/compliance/documents"],
  });

  const docs = data?.documents ?? [];

  const handleAdd = async () => {
    if (!form.title.trim()) { toast({ title: "Title required", variant: "destructive" }); return; }
    setSaving(true);
    try {
      const r = await apiRequest("POST", "/api/admin/compliance/documents", form);
      if (!r.ok) { const e = await r.json(); throw new Error(e.message); }
      toast({ title: "Document added" });
      setShowForm(false);
      setForm({ title: "", category: "AML_CFT", version: "1.0", fileUrl: "", notes: "" });
      refetch();
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally { setSaving(false); }
  };

  const categoryLabel: Record<string, string> = {
    AML_CFT: "AML/CFT Policy",
    PRIVACY: "Privacy Policy",
    KYC_PROCEDURES: "KYC Procedures",
    STR: "STR Guidelines",
    OTHER: "Other",
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold">Compliance Document Vault</h2>
          <p className="text-sm text-muted-foreground">AML/CFT policies, NDPA privacy notices, and internal procedures.</p>
        </div>
        {isSuperAdmin && (
          <Button size="sm" onClick={() => setShowForm(v => !v)} className="gap-1.5">
            <Upload className="w-3.5 h-3.5" /> Add Document
          </Button>
        )}
      </div>

      {showForm && (
        <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4">
          <p className="text-sm font-bold">New Compliance Document</p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-micro font-bold text-muted-foreground uppercase">Title</label>
              <input value={form.title} onChange={e => setForm(f => ({ ...f, title: e.target.value }))}
                placeholder="e.g. AML/CFT Policy" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary" />
            </div>
            <div>
              <label className="text-micro font-bold text-muted-foreground uppercase">Category</label>
              <select value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value }))}
                className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none">
                {Object.entries(categoryLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </div>
            <div>
              <label className="text-micro font-bold text-muted-foreground uppercase">Version</label>
              <input value={form.version} onChange={e => setForm(f => ({ ...f, version: e.target.value }))}
                placeholder="1.0" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary" />
            </div>
            <div>
              <label className="text-micro font-bold text-muted-foreground uppercase">File URL (optional)</label>
              <input value={form.fileUrl} onChange={e => setForm(f => ({ ...f, fileUrl: e.target.value }))}
                placeholder="https://..." className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary" />
            </div>
            <div className="col-span-2">
              <label className="text-micro font-bold text-muted-foreground uppercase">Notes</label>
              <input value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
                placeholder="Internal notes…" className="w-full mt-1 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-1 focus:ring-primary" />
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setShowForm(false)}>Cancel</Button>
            <Button size="sm" onClick={handleAdd} disabled={saving} className="gap-1.5">
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}
              {saving ? "Saving…" : "Add Document"}
            </Button>
          </div>
        </div>
      )}

      <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
        {isLoading ? (
          <div className="p-4 space-y-2">{[...Array(4)].map((_, i) => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
        ) : docs.length === 0 ? (
          <div className="p-12 text-center">
            <Database className="w-10 h-10 mx-auto mb-2 text-muted-foreground/30" />
            <p className="text-sm text-muted-foreground">No documents yet. Add your first compliance document.</p>
          </div>
        ) : (
          <div className="divide-y divide-border/40">
            {docs.map((doc: any) => (
              <div key={doc.id} className="flex items-start gap-4 px-5 py-4 hover:bg-muted/20 transition-colors">
                <div className="w-9 h-9 rounded-xl bg-info-surface flex items-center justify-center shrink-0">
                  <FileText className="w-4 h-4 text-info" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-semibold text-sm">{doc.title}</p>
                    <span className="text-micro px-2 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">v{doc.version}</span>
                    <span className="text-micro px-2 py-0.5 rounded-full bg-info-surface text-info font-semibold">
                      {categoryLabel[doc.category] ?? doc.category}
                    </span>
                    {!doc.isActive && (
                      <span className="text-micro px-2 py-0.5 rounded-full bg-muted text-muted-foreground">Archived</span>
                    )}
                  </div>
                  {doc.notes && <p className="text-xs text-muted-foreground mt-0.5 truncate">{doc.notes}</p>}
                  <p className="text-micro text-muted-foreground mt-0.5">
                    Added {doc.uploadedAt ? formatDate(doc.uploadedAt, "d MMM yyyy") : "—"}
                    {doc.uploadedBy && ` · by ${doc.uploadedBy}`}
                  </p>
                </div>
                {doc.fileUrl && (
                  <a href={doc.fileUrl} target="_blank" rel="noopener noreferrer"
                    className="shrink-0 p-1.5 hover:bg-muted rounded-lg transition-colors" title="View document">
                    <Eye className="w-3.5 h-3.5 text-muted-foreground" />
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function StrReportTab() {
  const { toast } = useToast();
  const [exporting, setExporting] = useState<"json" | "csv" | null>(null);

  const { data, isLoading, refetch } = useQuery<any>({
    queryKey: ["/api/admin/compliance/str-export", "preview"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/admin/compliance/str-export?format=json&preview=1`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load STR data");
      return r.json();
    },
  });

  const handleExport = async (format: "json" | "csv") => {
    setExporting(format);
    try {
      const r = await fetch(`${API_BASE}/api/admin/compliance/str-export?format=${format}`, { credentials: "include" });
      if (!r.ok) throw new Error("Export failed");
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `pulsepay_str_${new Date().toISOString().split("T")[0]}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      toast({ title: `STR Report downloaded (${format.toUpperCase()})` });
    } catch (e: any) {
      toast({ title: "Export failed", description: e.message, variant: "destructive" });
    } finally {
      setExporting(null);
    }
  };

  const records = data?.records ?? [];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-xl font-bold">Suspicious Transaction Reports (STR)</h2>
          <p className="text-sm text-muted-foreground">HIGH-risk transactions for NFIU filing. Export in JSON or CSV format.</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => refetch()} className="gap-1.5">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => handleExport("json")}
            disabled={exporting === "json"}
            className="gap-1.5"
          >
            {exporting === "json" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            Export JSON
          </Button>
          <Button
            size="sm"
            onClick={() => handleExport("csv")}
            disabled={exporting === "csv"}
            className="gap-1.5"
          >
            {exporting === "csv" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            Export CSV
          </Button>
        </div>
      </div>

      {}
      {data?.summary && (
        <div className="grid grid-cols-3 gap-3">
          <div className="bg-destructive-surface border border-destructive rounded-2xl p-4">
            <p className="text-2xl font-bold text-destructive">{data.summary.total ?? 0}</p>
            <p className="text-xs text-muted-foreground mt-0.5">HIGH-risk transactions</p>
          </div>
          <div className="bg-card border border-border/60 rounded-2xl p-4">
            <p className="text-2xl font-bold">₦{((data.summary.totalAmount ?? 0) / 1000).toFixed(1)}k</p>
            <p className="text-xs text-muted-foreground mt-0.5">Total amount flagged</p>
          </div>
          <div className="bg-card border border-border/60 rounded-2xl p-4">
            <p className="text-2xl font-bold">{data.summary.uniqueUsers ?? 0}</p>
            <p className="text-xs text-muted-foreground mt-0.5">Unique users flagged</p>
          </div>
        </div>
      )}

      {}
      <div className="bg-card border border-border/60 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-border/50 flex items-center gap-2">
          <AlertOctagon className="w-4 h-4 text-destructive" />
          <h3 className="font-bold text-sm">Flagged Transactions</h3>
          <span className="text-micro px-2 py-0.5 rounded-full bg-destructive-surface text-destructive font-semibold ml-auto">NFIU Format</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border/50 bg-muted/30">
                {["transaction_id", "date", "amount_ngn", "sender_id", "type", "risk_flag", "flagged_at"].map(h => (
                  <th key={h} className="px-4 py-3 text-left text-micro font-bold text-muted-foreground uppercase tracking-wide font-mono">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {isLoading ? (
                [...Array(5)].map((_, i) => (
                  <tr key={i}>
                    {[...Array(7)].map((__, j) => (
                      <td key={j} className="px-4 py-3"><Skeleton className="h-4 rounded" /></td>
                    ))}
                  </tr>
                ))
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-12 text-center">
                    <CheckCircle2 className="w-10 h-10 mx-auto mb-2 text-success/40" />
                    <p className="text-sm text-muted-foreground">No HIGH-risk transactions flagged. System is clean.</p>
                  </td>
                </tr>
              ) : (
                records.map((r: any) => (
                  <tr key={r.transaction_id} className="hover:bg-destructive/30 dark:hover:bg-destructive/5 transition-colors">
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">#{r.transaction_id}</td>
                    <td className="px-4 py-3 text-xs">{r.date ? formatDate(r.date, "d MMM yyyy HH:mm") : "—"}</td>
                    <td className="px-4 py-3 text-xs font-bold">₦{parseFloat(r.amount_ngn || "0").toLocaleString("en-NG")}</td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground truncate max-w-[100px]">{r.sender_id}</td>
                    <td className="px-4 py-3 text-xs capitalize">{r.type}</td>
                    <td className="px-4 py-3"><RiskBadge rating={r.risk_flag ?? "HIGH"} /></td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">{r.flagged_at ? formatDate(r.flagged_at, "d MMM HH:mm") : "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <p className="text-micro text-muted-foreground text-center">
        NFIU Reporting Format · Exported columns: transaction_id, date, amount_ngn, sender_id, receiver_id, type, risk_flag, flagged_at
      </p>
    </div>
  );
}
