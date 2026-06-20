import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import {
  PiggyBank, Plus, Lock, AlertTriangle, Loader2,
  CheckCircle2, ChevronRight, TrendingUp, Calendar, X
} from "lucide-react";
import { format, formatDistanceToNow } from "date-fns";

interface VaultSaving {
  id: number;
  name: string;
  targetAmount: string;
  savedAmount: string;
  interestRate: string;
  lockUntil?: string;
  isLocked: boolean;
  isBroken: boolean;
  isCompleted: boolean;
  createdAt: string;
}

type ViewState =
  | { screen: "home" }
  | { screen: "card"; vault: VaultSaving }
  | { screen: "withdraw"; vault: VaultSaving }
  | { screen: "deposit"; vault: VaultSaving };

function statusLabel(v: VaultSaving): { label: string; color: string } {
  if (v.isCompleted) return { label: "Matured", color: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" };
  if (v.isBroken) return { label: "Closed", color: "bg-muted text-muted-foreground" };
  const locked = v.isLocked && v.lockUntil && new Date() < new Date(v.lockUntil);
  if (locked) return { label: "Locked", color: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400" };
  return { label: "Active", color: "bg-primary/10 text-primary" };
}

function isLockActive(v: VaultSaving): boolean {
  return !!(v.isLocked && v.lockUntil && new Date() < new Date(v.lockUntil));
}

export default function Vault() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [view, setView] = useState<ViewState>({ screen: "home" });
  const [depositAmt, setDepositAmt] = useState("");
  const [newName, setNewName] = useState("");
  const [newTarget, setNewTarget] = useState("");
  const [newLockDays, setNewLockDays] = useState("0");
  const [showCreate, setShowCreate] = useState(false);

  const { data: vaults = [], isLoading } = useQuery<VaultSaving[]>({ queryKey: ["/api/vault"] });
  const safeVaults = Array.isArray(vaults) ? vaults : [];
  const activeVaults = safeVaults.filter((v) => !v.isBroken);
  const totalLocked = activeVaults.reduce((s, v) => s + parseFloat(v.savedAmount), 0);

  const createMutation = useMutation({
    mutationFn: (data: any) => apiRequest("POST", "/api/vault/create", data).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      toast({ title: "Vault created!" });
      setShowCreate(false);
      setNewName(""); setNewTarget(""); setNewLockDays("0");
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const depositMutation = useMutation({
    mutationFn: ({ id, amount }: { id: number; amount: number }) =>
      apiRequest("POST", `/api/vault/${id}/deposit`, { amount }).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      toast({ title: "Deposited successfully" });
      setDepositAmt("");
      setView({ screen: "home" });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const withdrawMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/vault/${id}/withdraw`).then((r) => r.json()),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      toast({
        title: "Withdrawal complete",
        description: `₦${Number(data.payout || 0).toLocaleString()} returned to your wallet.`,
      });
      setView({ screen: "home" });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  /* ── WITHDRAWAL SCREEN ── */
  if (view.screen === "withdraw") {
    const v = view.vault;
    const saved = parseFloat(v.savedAmount);
    const locked = isLockActive(v);
    const PENALTY_RATE = 0.025;
    const penalty = locked ? parseFloat((saved * PENALTY_RATE).toFixed(2)) : 0;
    const payout = saved - penalty;

    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "card", vault: v })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <h2 className="text-xl font-bold mb-1">Withdraw Funds</h2>
          <p className="text-sm text-muted-foreground mb-6">{v.name}</p>

          {/* Summary card */}
          <div className="rounded-2xl border border-border/60 bg-card divide-y divide-border/50 mb-5">
            <div className="flex items-center justify-between px-4 py-3.5">
              <span className="text-sm text-muted-foreground">Original Principal</span>
              <span className="font-semibold text-sm">₦{saved.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
            </div>
            {locked && (
              <div className="flex items-center justify-between px-4 py-3.5">
                <span className="text-sm text-destructive">Early Break Penalty (2.5%)</span>
                <span className="font-semibold text-sm text-destructive">− ₦{penalty.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
              </div>
            )}
            <div className="flex items-center justify-between px-4 py-3.5 bg-muted/30">
              <span className="text-sm font-bold">Net Payout</span>
              <span className="font-bold text-base">₦{payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
            </div>
          </div>

          {locked && (
            <div className="flex gap-2.5 p-3.5 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 mb-5">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div className="text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
                <strong>Early withdrawal warning.</strong> This vault is locked until{" "}
                {format(new Date(v.lockUntil!), "dd MMM yyyy")}. Breaking it early incurs a{" "}
                <strong>2.5% penalty</strong> on your saved principal.
              </div>
            </div>
          )}

          <Button
            variant="destructive"
            className="w-full h-11 font-semibold"
            onClick={() => withdrawMutation.mutate(v.id)}
            disabled={withdrawMutation.isPending}
            data-testid={`button-confirm-withdraw-${v.id}`}
          >
            {withdrawMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
            Confirm — Receive ₦{payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
          </Button>
        </div>
      </Layout>
    );
  }

  /* ── DEPOSIT SCREEN ── */
  if (view.screen === "deposit") {
    const v = view.vault;
    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "card", vault: v })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <h2 className="text-xl font-bold mb-1">Add to Vault</h2>
          <p className="text-sm text-muted-foreground mb-6">{v.name}</p>

          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Amount (₦)</Label>
              <Input
                type="number"
                placeholder="0.00"
                min="100"
                value={depositAmt}
                onChange={(e) => setDepositAmt(e.target.value)}
                className="h-12 text-base"
                data-testid="input-deposit-amount"
              />
            </div>
            <div className="flex gap-2">
              {[500, 1000, 5000, 10000].map((amt) => (
                <button
                  key={amt}
                  onClick={() => setDepositAmt(String(amt))}
                  className="flex-1 py-2 rounded-xl border border-border/60 text-xs font-semibold hover:bg-muted transition-colors"
                >
                  ₦{amt.toLocaleString()}
                </button>
              ))}
            </div>
            <Button
              className="w-full h-11"
              disabled={!depositAmt || parseFloat(depositAmt) <= 0 || depositMutation.isPending}
              onClick={() => depositMutation.mutate({ id: v.id, amount: parseFloat(depositAmt) })}
              data-testid="button-confirm-deposit"
            >
              {depositMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
              Add ₦{depositAmt ? Number(depositAmt).toLocaleString() : "0"} to Vault
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── VAULT CARD DETAIL SCREEN ── */
  if (view.screen === "card") {
    const v = view.vault;
    const locked = isLockActive(v);
    const progress = Math.min(100, (parseFloat(v.savedAmount) / parseFloat(v.targetAmount)) * 100);
    const { label, color } = statusLabel(v);

    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "home" })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> All Vaults
          </button>

          {/* Clean vault card */}
          <div className="rounded-2xl border border-border/60 bg-card shadow-sm overflow-hidden mb-5" data-testid={`vault-detail-${v.id}`}>
            <div className="px-5 pt-5 pb-4">
              <div className="flex items-start justify-between mb-4">
                <div>
                  <p className="text-xs text-muted-foreground uppercase tracking-wider font-medium mb-0.5">Vault Name</p>
                  <h3 className="font-bold text-lg text-foreground">{v.name}</h3>
                </div>
                <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${color}`}>{label}</span>
              </div>

              {/* Balance */}
              <div className="mb-4">
                <p className="text-xs text-muted-foreground mb-0.5">Saved</p>
                <p className="text-3xl font-bold text-foreground">
                  ₦{parseFloat(v.savedAmount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Target: ₦{parseFloat(v.targetAmount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </p>
              </div>

              {/* Progress bar */}
              <div className="mb-4">
                <div className="flex justify-between text-xs text-muted-foreground mb-1.5">
                  <span>{progress.toFixed(0)}% of goal</span>
                  <span className="flex items-center gap-1"><TrendingUp className="w-3 h-3" />{v.interestRate}% p.a.</span>
                </div>
                <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>

              {/* Maturity date */}
              {v.isLocked && v.lockUntil && (
                <div className="flex items-center gap-2 py-3 px-3.5 rounded-xl bg-muted/40 border border-border/40">
                  <Calendar className="w-4 h-4 text-muted-foreground shrink-0" />
                  <div>
                    <p className="text-xs text-muted-foreground">Maturity Date</p>
                    <p className="text-sm font-semibold text-foreground">
                      {format(new Date(v.lockUntil), "dd MMM yyyy")}
                      {locked && (
                        <span className="ml-2 text-xs text-muted-foreground font-normal">
                          ({formatDistanceToNow(new Date(v.lockUntil), { addSuffix: true })})
                        </span>
                      )}
                    </p>
                  </div>
                </div>
              )}
            </div>

            {v.isCompleted && (
              <div className="px-5 pb-4">
                <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400 font-semibold">
                  <CheckCircle2 className="w-4 h-4" />
                  Vault matured! Your funds are ready.
                </div>
              </div>
            )}
          </div>

          {/* Action buttons */}
          {!v.isBroken && (
            <div className="space-y-2">
              {!v.isCompleted && (
                <Button
                  variant="outline"
                  className="w-full h-11"
                  onClick={() => setView({ screen: "deposit", vault: v })}
                  data-testid={`button-deposit-${v.id}`}
                >
                  <Plus className="w-4 h-4 mr-2" /> Add Funds
                </Button>
              )}
              <Button
                variant="ghost"
                className="w-full h-11 text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={() => setView({ screen: "withdraw", vault: v })}
                data-testid={`button-withdraw-${v.id}`}
              >
                {locked ? (
                  <><Lock className="w-4 h-4 mr-2" />Break Vault (2.5% penalty)</>
                ) : (
                  "Withdraw All Funds"
                )}
              </Button>
            </div>
          )}
          {v.isBroken && (
            <p className="text-center text-sm text-muted-foreground">This vault has been closed.</p>
          )}
        </div>
      </Layout>
    );
  }

  /* ── HOME SCREEN ── */
  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5">

        {/* Hero — Total Locked Balance */}
        <div className="rounded-2xl bg-card border border-border/60 px-5 py-5 shadow-sm">
          <p className="text-xs text-muted-foreground uppercase tracking-wider font-medium mb-1">Total Saved</p>
          <p className="text-4xl font-bold text-foreground leading-tight">
            ₦{totalLocked.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
          </p>
          <div className="flex items-center gap-4 mt-3">
            <span className="text-xs text-muted-foreground">
              {activeVaults.filter((v) => !v.isCompleted && !v.isBroken).length} active vault{activeVaults.length !== 1 ? "s" : ""}
            </span>
            <span className="text-xs text-muted-foreground">
              {activeVaults.filter((v) => v.isCompleted).length} matured
            </span>
          </div>
        </div>

        {/* Create vault */}
        {!showCreate ? (
          <Button
            onClick={() => setShowCreate(true)}
            className="w-full h-11"
            data-testid="button-new-vault"
          >
            <Plus className="w-4 h-4 mr-2" /> Create New Vault
          </Button>
        ) : (
          <div className="rounded-2xl border border-border/60 bg-card p-5 space-y-4 shadow-sm">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-base">New Vault</h3>
              <button onClick={() => setShowCreate(false)} className="p-1.5 rounded-lg hover:bg-muted transition-colors">
                <X className="w-4 h-4 text-muted-foreground" />
              </button>
            </div>
            <div className="space-y-1">
              <Label>Vault Name</Label>
              <Input placeholder="e.g. Emergency Fund, iPhone" value={newName} onChange={(e) => setNewName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>Target Amount (₦)</Label>
              <Input type="number" placeholder="100,000" value={newTarget} onChange={(e) => setNewTarget(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>Lock Period (days)</Label>
              <Input type="number" placeholder="0 = no lock" min="0" value={newLockDays} onChange={(e) => setNewLockDays(e.target.value)} />
              <p className="text-xs text-muted-foreground">
                Locked vaults earn <strong>{activeVaults[0]?.interestRate ?? "7"}% p.a.</strong> interest. Early break incurs 2.5% penalty.
              </p>
            </div>
            <Button
              className="w-full"
              disabled={!newName || !newTarget || createMutation.isPending}
              onClick={() => createMutation.mutate({ name: newName, targetAmount: parseFloat(newTarget), lockDays: parseInt(newLockDays) || 0 })}
              data-testid="button-create-vault"
            >
              {createMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
              Create Vault
            </Button>
          </div>
        )}

        {/* Vault list */}
        {isLoading ? (
          <div className="space-y-3">
            {[1, 2].map((i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}
          </div>
        ) : safeVaults.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-card p-10 flex flex-col items-center text-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center">
              <PiggyBank className="w-6 h-6 text-primary" />
            </div>
            <div>
              <p className="font-semibold text-sm">No vaults yet</p>
              <p className="text-xs text-muted-foreground mt-1">Create a savings vault and start earning 7% p.a. interest.</p>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {safeVaults.map((v) => {
              const { label, color } = statusLabel(v);
              const locked = isLockActive(v);
              const progress = Math.min(100, (parseFloat(v.savedAmount) / parseFloat(v.targetAmount)) * 100);
              return (
                <button
                  key={v.id}
                  onClick={() => !v.isBroken && setView({ screen: "card", vault: v })}
                  className={`w-full rounded-2xl border border-border/60 bg-card px-4 py-4 text-left shadow-sm hover:shadow-md transition-shadow ${v.isBroken ? "opacity-50 cursor-default" : "cursor-pointer"}`}
                  data-testid={`vault-row-${v.id}`}
                >
                  <div className="flex items-center justify-between mb-2.5">
                    <div className="flex items-center gap-2">
                      <div className="w-8 h-8 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                        <PiggyBank className="w-4 h-4 text-primary" />
                      </div>
                      <div>
                        <p className="font-semibold text-sm text-foreground">{v.name}</p>
                        {locked && v.lockUntil && (
                          <p className="text-xs text-muted-foreground flex items-center gap-1">
                            <Lock className="w-3 h-3" />
                            Matures {format(new Date(v.lockUntil), "dd MMM yyyy")}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="text-right">
                      <p className="font-bold text-sm text-foreground">₦{parseFloat(v.savedAmount).toLocaleString()}</p>
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${color}`}>{label}</span>
                    </div>
                  </div>

                  {/* Progress bar */}
                  <div className="h-1 rounded-full bg-muted overflow-hidden">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${progress}%` }} />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Layout>
  );
}
