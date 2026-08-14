import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, newIdempotencyKey } from "@/lib/queryClient";
import { useWallet } from "@/hooks/use-wallet";
import {
  PiggyBank, Plus, Lock, AlertTriangle, Loader2,
  CheckCircle2, ChevronRight, Calendar, X, ChevronDown, Check, Wallet
} from "lucide-react";
import { format, formatDistanceToNow } from "date-fns";
import { toUserMessage } from "@/lib/errors";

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
  if (v.isCompleted) return { label: "Matured", color: "bg-success-surface text-success" };
  if (v.isBroken) return { label: "Closed", color: "bg-muted text-muted-foreground" };
  const locked = v.isLocked && v.lockUntil && new Date() < new Date(v.lockUntil);
  if (locked) return { label: "Locked", color: "bg-info-surface text-info" };
  return { label: "Active", color: "bg-primary/10 text-primary" };
}

function isLockActive(v: VaultSaving): boolean {
  return !!(v.isLocked && v.lockUntil && new Date() < new Date(v.lockUntil));
}

/**
 * Early-break rate for STATIC PRODUCT COPY only — a button label and the
 * create-vault explainer, neither of which has a vault to quote against yet.
 *
 * The server is authoritative. Every figure the customer actually confirms comes
 * from GET /api/vault/:id/withdraw-preview, which is computed by the same
 * function that performs the charge. This constant exists so the two remaining
 * pieces of prose are not two more independent copies of the number; it must
 * never be used to compute a payout.
 *
 * Mirrors VAULT_EARLY_BREAK_PENALTY_LABEL in api-server/src/vault/policy.ts.
 */
export const EARLY_BREAK_RATE_COPY = "2.5%";

export default function Vault() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: walletData } = useWallet();
  const walletBalance = parseFloat(walletData?.balance ?? "0");
  const [view, setView] = useState<ViewState>({ screen: "home" });
  const [depositAmt, setDepositAmt] = useState("");
  const [newName, setNewName] = useState("");
  const [newTarget, setNewTarget] = useState("");
  const [lockOption, setLockOption] = useState<"flexible" | "30" | "90" | "180" | "custom">("flexible");
  const [customDate, setCustomDate] = useState("");
  const [showLockDropdown, setShowLockDropdown] = useState(false);
  const [showCreate, setShowCreate] = useState(false);

  const LOCK_OPTIONS = [
    { id: "flexible" as const, label: "Flexible (No Lock)" },
    { id: "30" as const, label: "30 Days (1 Month)" },
    { id: "90" as const, label: "90 Days (3 Months)" },
    { id: "180" as const, label: "180 Days (6 Months)" },
    { id: "custom" as const, label: "Custom Duration (Calendar Picker)" },
  ];

  const getLockDays = () => {
    if (lockOption === "flexible") return 0;
    if (lockOption === "custom") {
      if (!customDate) return 0;
      const diff = Math.ceil((new Date(customDate).getTime() - Date.now()) / 86400000);
      return Math.max(1, diff);
    }
    return parseInt(lockOption);
  };

  const { data: vaults = [], isLoading } = useQuery<VaultSaving[]>({ queryKey: ["/api/vault"] });
  const safeVaults = Array.isArray(vaults) ? vaults : [];
  const activeVaults = safeVaults.filter((v) => !v.isBroken);
  const totalLocked = activeVaults.reduce((s, v) => s + parseFloat(v.savedAmount), 0);

  const createMutation = useMutation({
    mutationFn: (data: any) => apiRequest("POST", "/api/vault/create", data).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({ title: "Vault created!" });
      setShowCreate(false);
      setNewName(""); setNewTarget(""); setLockOption("flexible"); setCustomDate("");
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "transfer"), variant: "destructive" }),
  });

  const depositMutation = useMutation({
    mutationFn: ({ id, amount }: { id: number; amount: number }) =>
      apiRequest("POST", `/api/vault/${id}/deposit`, { amount }).then((r) => r.json()),
    onSuccess: (_data: any, vars: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({ title: "₦" + Number(vars.amount).toLocaleString("en-NG") + " saved to vault", description: "Your wallet has been debited successfully." });
      setDepositAmt("");
      setView({ screen: "home" });
    },
    onError: (e: any) => {
      const msg = e?.message || "";
      const friendly = msg.toLowerCase().includes("fetch") || msg.toLowerCase().includes("network")
        ? "Connection error — please check your internet and try again."
        : msg || "Deposit failed. Please try again.";
      toast({ title: "Deposit failed", description: friendly, variant: "destructive" });
    },
  });

  /**
   * Authoritative penalty quote for the vault being withdrawn.
   *
   * Withdrawal is irreversible, so the customer must be shown the real cost
   * before confirming — and it must be the server's figure, not a number the
   * client derived for itself.
   */
  const withdrawVaultId = view.screen === "withdraw" ? view.vault.id : null;
  const { data: quote, isLoading: quoteLoading, isError: quoteError } = useQuery<{
    saved: number; penalty: number; payout: number; isEarlyBreak: boolean;
    penaltyRate: number; penaltyRateLabel: string; lockUntil: string | null; message: string;
  }>({
    queryKey: ["/api/vault", withdrawVaultId, "withdraw-preview"],
    queryFn: () => apiRequest("GET", `/api/vault/${withdrawVaultId}/withdraw-preview`).then((r) => r.json()),
    enabled: withdrawVaultId !== null,
    staleTime: 0,
  });

  const withdrawMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/vault/${id}/withdraw`, undefined, {
      idempotencyKey: newIdempotencyKey(),
    }).then((r) => r.json()),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      const payout = Number(data.payout || 0);
      const penalty = Number(data.penalty || 0);
      const description = penalty > 0
        ? `₦${payout.toLocaleString("en-NG")} credited to your wallet (₦${penalty.toLocaleString("en-NG")} early break penalty deducted).`
        : `₦${payout.toLocaleString("en-NG")} credited to your wallet.`;
      toast({ title: "Vault withdrawn", description });
      setView({ screen: "home" });
    },
    onError: (e: any) => {
      const msg = e?.message || "";
      const friendly = msg.toLowerCase().includes("fetch") || msg.toLowerCase().includes("network")
        ? "Connection error — please check your internet and try again."
        : msg || "Withdrawal failed. Please try again.";
      toast({ title: "Withdrawal failed", description: friendly, variant: "destructive" });
    },
  });

  /* ── WITHDRAWAL SCREEN ── */
  if (view.screen === "withdraw") {
    const v = view.vault;

    // The figures shown here are QUOTED BY THE SERVER, from the same function
    // that performs the charge. They used to be recalculated in this component
    // from its own hardcoded rate, which made the client a second, independent
    // definition of the fee. If the two ever disagreed, the customer would
    // confirm one number and be charged another — and the client's copy is the
    // one they actually read before deciding.
    const saved = quote ? quote.saved : parseFloat(v.savedAmount);
    const locked = quote ? quote.isEarlyBreak : isLockActive(v);
    const penalty = quote ? quote.penalty : 0;
    const payout = quote ? quote.payout : saved;
    const penaltyRateLabel = quote?.penaltyRateLabel ?? "";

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
            {locked && penalty > 0 && (
              <div className="flex items-center justify-between px-4 py-3.5">
                <span className="text-sm text-destructive">Early Break Penalty ({penaltyRateLabel})</span>
                <span className="font-semibold text-sm text-destructive">− ₦{penalty.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
              </div>
            )}
            <div className="flex items-center justify-between px-4 py-3.5 bg-muted/30">
              <span className="text-sm font-bold">Net Payout</span>
              <span className="font-bold text-base">₦{payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
            </div>
          </div>

          {locked && penalty > 0 && (
            <div className="flex gap-2.5 p-3.5 rounded-xl bg-warning-surface border border-warning/30 mb-5">
              <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
              <div className="text-xs text-warning leading-relaxed">
                <strong>Early withdrawal warning.</strong> This vault is locked until{" "}
                {format(new Date(v.lockUntil!), "dd MMM yyyy")}. Breaking it early incurs a{" "}
                <strong>{penaltyRateLabel} penalty</strong> on your saved principal.
              </div>
            </div>
          )}

          {quoteError && (
            <div className="flex gap-2.5 p-3.5 rounded-xl bg-destructive/10 border border-destructive/30 mb-5">
              <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
              <div className="text-xs text-destructive leading-relaxed">
                We couldn't work out what this withdrawal would cost. Please try again in a moment
                — we won't withdraw anything until we can show you the exact figure.
              </div>
            </div>
          )}

          {/*
            Confirmation is blocked until the server has quoted the cost. Letting
            the customer confirm against a placeholder would be agreeing to a
            charge they were never shown.
          */}
          <Button
            variant="destructive"
            className="w-full h-11 font-semibold"
            onClick={() => withdrawMutation.mutate(v.id)}
            disabled={withdrawMutation.isPending || quoteLoading || !quote}
            data-testid={`button-confirm-withdraw-${v.id}`}
          >
            {withdrawMutation.isPending || quoteLoading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
            {quoteLoading
              ? "Working out your payout…"
              : !quote
                ? "Payout unavailable"
                : `Confirm — Receive ₦${payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
          </Button>
        </div>
      </Layout>
    );
  }

  /* ── DEPOSIT SCREEN ── */
  if (view.screen === "deposit") {
    const v = view.vault;
    const depositParsed = parseFloat(depositAmt) || 0;
    const balanceAfter = walletBalance - depositParsed;
    const insufficient = depositParsed > 0 && depositParsed > walletBalance;

    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "card", vault: v })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <h2 className="text-xl font-bold mb-1">Add to Vault</h2>
          <p className="text-sm text-muted-foreground mb-6">{v.name}</p>

          {/* Live wallet balance card */}
          <div className="rounded-2xl border border-border/60 bg-card divide-y divide-border/40 mb-5">
            <div className="flex items-center justify-between px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Wallet className="w-4 h-4 text-muted-foreground" />
                <span className="text-sm text-muted-foreground">Available Balance</span>
              </div>
              <span className="font-bold text-sm">
                ₦{walletBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
              </span>
            </div>
            {depositParsed > 0 && (
              <div className="flex items-center justify-between px-4 py-3.5 bg-muted/30">
                <span className="text-sm text-muted-foreground">Balance after deposit</span>
                <span className={`font-bold text-sm ${insufficient ? "text-destructive" : "text-foreground"}`}>
                  ₦{Math.max(0, balanceAfter).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </span>
              </div>
            )}
          </div>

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
              {insufficient && (
                <p className="text-xs text-destructive font-medium flex items-center gap-1.5 mt-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Amount exceeds your available balance
                </p>
              )}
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
              disabled={!depositAmt || depositParsed <= 0 || insufficient || depositMutation.isPending}
              onClick={() => depositMutation.mutate({ id: v.id, amount: depositParsed })}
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
                  <span>{v.isLocked ? "Locked vault" : "Flexible vault"}</span>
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
                <div className="flex items-center gap-2 text-sm text-success font-semibold">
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
                  <><Lock className="w-4 h-4 mr-2" />Break Vault ({EARLY_BREAK_RATE_COPY} penalty)</>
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
            <div className="space-y-1.5">
              <Label>Lock Period</Label>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowLockDropdown(!showLockDropdown)}
                  className="w-full flex items-center justify-between h-10 px-3 rounded-md border border-input bg-background text-sm hover:border-primary/40 transition-colors"
                  data-testid="button-lock-period"
                >
                  <span className={lockOption === "flexible" ? "text-foreground" : "text-foreground font-medium"}>
                    {LOCK_OPTIONS.find(o => o.id === lockOption)?.label}
                  </span>
                  <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform duration-200 ${showLockDropdown ? "rotate-180" : ""}`} />
                </button>

                {showLockDropdown && (
                  <div className="absolute top-full left-0 right-0 z-50 mt-1 rounded-xl border border-border bg-card shadow-xl overflow-hidden">
                    {LOCK_OPTIONS.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => { setLockOption(opt.id); setShowLockDropdown(false); }}
                        className={`w-full flex items-center justify-between px-4 py-3 text-sm transition-colors text-left ${lockOption === opt.id ? "bg-primary/8 text-primary font-semibold" : "hover:bg-muted/60"}`}
                        data-testid={`option-lock-${opt.id}`}
                      >
                        <span>{opt.label}</span>
                        {lockOption === opt.id && <Check className="w-4 h-4 text-primary shrink-0" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {lockOption === "custom" && (
                <Input
                  type="date"
                  min={new Date(Date.now() + 86400000).toISOString().split("T")[0]}
                  value={customDate}
                  onChange={(e) => setCustomDate(e.target.value)}
                  className="mt-1.5"
                  data-testid="input-custom-date"
                />
              )}

              <p className={`text-xs leading-relaxed ${lockOption === "flexible" ? "text-muted-foreground" : "text-warning"}`}>
                {lockOption === "flexible"
                  ? "Flexible vault. Stash or withdraw your money anytime for free."
                  : `Locked vault. Breaking this vault before the maturity date will incur a ${EARLY_BREAK_RATE_COPY} early break penalty.`}
              </p>
            </div>
            <Button
              className="w-full"
              disabled={!newName || !newTarget || (lockOption === "custom" && !customDate) || createMutation.isPending}
              onClick={() => createMutation.mutate({ name: newName, targetAmount: parseFloat(newTarget), lockDays: getLockDays() })}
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
              <p className="text-xs text-muted-foreground mt-1">Create your first vault to start saving towards your goals.</p>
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
                      <span className={`text-micro font-semibold px-2 py-0.5 rounded-full ${color}`}>{label}</span>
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
