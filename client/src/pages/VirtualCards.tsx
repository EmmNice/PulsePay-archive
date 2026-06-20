import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import {
  CreditCard, Plus, Loader2, Lock, Snowflake,
  Eye, EyeOff, ArrowDownLeft, ArrowUpRight, Trash2,
  X, ChevronRight, ShieldCheck, Wifi
} from "lucide-react";

interface VirtualCard {
  id: number;
  cardId: string;
  maskedNumber?: string;
  expiryMonth?: string;
  expiryYear?: string;
  cardType: string;
  currency: string;
  balance: string;
  nameOnCard?: string;
  status: string;
}

function CurrencyBadge({ currency }: { currency: string }) {
  const isUsd = currency === "USD";
  return (
    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${isUsd ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400" : "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400"}`}>
      {currency}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    active: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
    frozen: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400",
    terminated: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
    pending: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  };
  return (
    <span className={`text-[10px] font-bold px-2.5 py-1 rounded-full uppercase tracking-wide ${map[status] || "bg-muted text-muted-foreground"}`}>
      {status}
    </span>
  );
}

function CardVisual({ card, showDetails }: { card: VirtualCard; showDetails: boolean }) {
  const isUsd = card.currency === "USD";
  const frozen = card.status === "frozen";
  const terminated = card.status === "terminated";
  const pending = card.status === "pending";

  const bgClass = terminated
    ? "bg-gradient-to-br from-slate-400 to-slate-600"
    : frozen
    ? "bg-gradient-to-br from-slate-600 to-slate-800"
    : isUsd
    ? "bg-gradient-to-br from-[#1a1a2e] to-[#16213e]"
    : "bg-gradient-to-br from-[#0f3460] to-[#533483]";

  return (
    <div className={`relative rounded-2xl overflow-hidden ${bgClass} aspect-[1.586/1] w-full shadow-lg select-none`}>
      {/* Frosted overlay for frozen */}
      {(frozen || pending) && (
        <div className="absolute inset-0 bg-black/30 backdrop-blur-[1px] flex items-center justify-center">
          <div className="flex flex-col items-center gap-1.5 text-white">
            {frozen ? (
              <>
                <Snowflake className="w-6 h-6 opacity-90" />
                <span className="text-xs font-semibold tracking-wide uppercase opacity-90">Frozen</span>
              </>
            ) : (
              <>
                <Loader2 className="w-5 h-5 animate-spin opacity-80" />
                <span className="text-xs font-semibold tracking-wide uppercase opacity-80">Pending Activation</span>
              </>
            )}
          </div>
        </div>
      )}

      <div className="absolute inset-0 p-5 flex flex-col justify-between">
        {/* Top row */}
        <div className="flex items-start justify-between">
          <div className="flex flex-col gap-1">
            <span className="text-white/60 text-[10px] font-medium tracking-widest uppercase">PulsePay</span>
            <CurrencyBadge currency={card.currency} />
          </div>
          {/* Chip */}
          <div className="w-9 h-7 rounded bg-gradient-to-br from-yellow-200 to-yellow-400 opacity-80 flex items-center justify-center">
            <div className="w-5 h-4 rounded-sm border border-yellow-600/30 grid grid-cols-2 gap-px p-0.5">
              <div className="bg-yellow-500/40 rounded-sm" /><div className="bg-yellow-500/40 rounded-sm" />
              <div className="bg-yellow-500/40 rounded-sm" /><div className="bg-yellow-500/40 rounded-sm" />
            </div>
          </div>
        </div>

        {/* PAN */}
        <div className="text-white font-mono tracking-[0.2em] text-base font-semibold drop-shadow">
          {showDetails && card.maskedNumber
            ? card.maskedNumber
            : "•••• •••• •••• ••••"}
        </div>

        {/* Bottom row */}
        <div className="flex items-end justify-between">
          <div>
            <p className="text-white/50 text-[9px] uppercase tracking-wider mb-0.5">Card Holder</p>
            <p className="text-white text-xs font-semibold truncate max-w-[140px]">
              {card.nameOnCard || "—"}
            </p>
          </div>
          <div className="text-right">
            <p className="text-white/50 text-[9px] uppercase tracking-wider mb-0.5">Expires</p>
            <p className="text-white text-xs font-semibold">
              {showDetails && card.expiryMonth && card.expiryYear
                ? `${card.expiryMonth}/${card.expiryYear}`
                : "••/••"}
            </p>
          </div>
          <div className="ml-2 opacity-80">
            {/* Network logo placeholder */}
            {card.cardType === "VISA" && (
              <span className="text-white font-bold italic text-base tracking-tight">VISA</span>
            )}
            {card.cardType === "VERVE" && (
              <span className="text-white font-bold text-xs tracking-tight">VERVE</span>
            )}
            {card.cardType === "MASTERCARD" && (
              <div className="flex -space-x-1.5">
                <div className="w-4 h-4 rounded-full bg-red-500 opacity-90" />
                <div className="w-4 h-4 rounded-full bg-amber-400 opacity-90" />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

type ViewState =
  | { screen: "list" }
  | { screen: "detail"; card: VirtualCard }
  | { screen: "fund"; card: VirtualCard }
  | { screen: "withdraw"; card: VirtualCard }
  | { screen: "create" };

export default function VirtualCards() {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [view, setView] = useState<ViewState>({ screen: "list" });
  const [showDetails, setShowDetails] = useState(false);
  const [fundAmt, setFundAmt] = useState("");
  const [withdrawAmt, setWithdrawAmt] = useState("");
  const [newCurrency, setNewCurrency] = useState<"USD" | "NGN">("USD");

  const kycTier = (user as any)?.kycTier ?? 0;
  const canCreate = kycTier >= 1;

  const { data: cards = [], isLoading } = useQuery<VirtualCard[]>({ queryKey: ["/api/cards"] });
  const safeCards = Array.isArray(cards) ? cards : [];

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
    queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
  };

  const createMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/cards/create", { currency: newCurrency }).then((r) => r.json()),
    onSuccess: (card) => {
      invalidate();
      toast({ title: `${newCurrency} card created!` });
      setView({ screen: "detail", card });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const freezeMutation = useMutation({
    mutationFn: (cardId: string) =>
      apiRequest("POST", `/api/cards/${cardId}/${safeCards.find((c) => c.cardId === cardId)?.status === "frozen" ? "unfreeze" : "freeze"}`).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      toast({ title: updated.status === "frozen" ? "Card frozen" : "Card unfrozen" });
      if (view.screen === "detail") setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const terminateMutation = useMutation({
    mutationFn: (cardId: string) => apiRequest("DELETE", `/api/cards/${cardId}`).then((r) => r.json()),
    onSuccess: () => { invalidate(); toast({ title: "Card terminated" }); setView({ screen: "list" }); },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const fundMutation = useMutation({
    mutationFn: ({ cardId, amount }: { cardId: string; amount: number }) =>
      apiRequest("POST", `/api/cards/${cardId}/fund`, { amountNgn: amount }).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      toast({ title: "Card funded!" });
      setFundAmt("");
      setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const withdrawMutation = useMutation({
    mutationFn: ({ cardId, amount }: { cardId: string; amount: number }) =>
      apiRequest("POST", `/api/cards/${cardId}/withdraw`, { amountUsd: amount }).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      toast({ title: "Withdrawn to wallet" });
      setWithdrawAmt("");
      setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  /* ── FUND SCREEN ── */
  if (view.screen === "fund") {
    const card = view.card;
    const isUsd = card.currency === "USD";
    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "detail", card })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <h2 className="text-xl font-bold mb-1">Fund Card</h2>
          <p className="text-sm text-muted-foreground mb-6">{card.maskedNumber}</p>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>{isUsd ? "Amount in ₦ (converted to $)" : "Amount in ₦"}</Label>
              <Input type="number" placeholder="e.g. 5,000" value={fundAmt} onChange={(e) => setFundAmt(e.target.value)} className="h-12 text-base" />
              {isUsd && (
                <p className="text-xs text-muted-foreground">FX spread applied. Final USD amount shown after confirmation.</p>
              )}
            </div>
            <div className="flex gap-2">
              {[2000, 5000, 10000, 20000].map((amt) => (
                <button key={amt} onClick={() => setFundAmt(String(amt))} className="flex-1 py-2 rounded-xl border border-border/60 text-xs font-semibold hover:bg-muted transition-colors">
                  ₦{(amt / 1000).toFixed(0)}k
                </button>
              ))}
            </div>
            <Button
              className="w-full h-11"
              disabled={!fundAmt || parseFloat(fundAmt) <= 0 || fundMutation.isPending}
              onClick={() => fundMutation.mutate({ cardId: card.cardId, amount: parseFloat(fundAmt) })}
              data-testid="button-confirm-fund"
            >
              {fundMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowDownLeft className="w-4 h-4 mr-2" />}
              Fund ₦{fundAmt ? Number(fundAmt).toLocaleString() : "0"}
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── WITHDRAW SCREEN ── */
  if (view.screen === "withdraw") {
    const card = view.card;
    const isUsd = card.currency === "USD";
    const maxStr = isUsd ? `$${parseFloat(card.balance).toFixed(2)}` : `₦${parseFloat(card.balance).toLocaleString()}`;
    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "detail", card })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <h2 className="text-xl font-bold mb-1">Withdraw to Wallet</h2>
          <p className="text-sm text-muted-foreground mb-6">Available: {maxStr}</p>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Amount {isUsd ? "($)" : "(₦)"}</Label>
              <Input type="number" placeholder={`Max ${maxStr}`} max={parseFloat(card.balance)} value={withdrawAmt} onChange={(e) => setWithdrawAmt(e.target.value)} className="h-12 text-base" />
              {isUsd && <p className="text-xs text-muted-foreground">Converted to ₦ at the current spot rate.</p>}
            </div>
            <Button
              className="w-full h-11"
              variant="outline"
              disabled={!withdrawAmt || parseFloat(withdrawAmt) <= 0 || parseFloat(withdrawAmt) > parseFloat(card.balance) || withdrawMutation.isPending}
              onClick={() => withdrawMutation.mutate({ cardId: card.cardId, amount: parseFloat(withdrawAmt) })}
              data-testid="button-confirm-withdraw"
            >
              {withdrawMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowUpRight className="w-4 h-4 mr-2" />}
              Withdraw to Wallet
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── CARD DETAIL SCREEN ── */
  if (view.screen === "detail") {
    const card = view.card;
    const frozen = card.status === "frozen";
    const terminated = card.status === "terminated";
    const isUsd = card.currency === "USD";
    const balanceStr = isUsd
      ? `$${parseFloat(card.balance).toFixed(2)}`
      : `₦${parseFloat(card.balance).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;

    return (
      <Layout>
        <div className="max-w-md mx-auto space-y-5">
          <button onClick={() => setView({ screen: "list" })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ChevronRight className="w-4 h-4 rotate-180" /> All Cards
          </button>

          {/* Card visual */}
          <CardVisual card={card} showDetails={showDetails} />

          {/* Show/hide details */}
          <button
            onClick={() => setShowDetails(!showDetails)}
            className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mx-auto"
            data-testid="button-toggle-details"
          >
            {showDetails ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            {showDetails ? "Hide Card Details" : "View Card Details"}
          </button>

          {/* Balance + status */}
          <div className="rounded-2xl border border-border/60 bg-card px-5 py-4 shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs text-muted-foreground mb-0.5">Card Balance</p>
                <p className="text-2xl font-bold text-foreground">{balanceStr}</p>
              </div>
              <StatusBadge status={card.status} />
            </div>
          </div>

          {/* Actions */}
          {!terminated && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  className="h-11"
                  disabled={frozen || card.status === "pending"}
                  onClick={() => setView({ screen: "fund", card })}
                  data-testid={`button-fund-${card.id}`}
                >
                  <ArrowDownLeft className="w-4 h-4 mr-2" /> Fund
                </Button>
                <Button
                  variant="outline"
                  className="h-11"
                  disabled={frozen || parseFloat(card.balance) <= 0 || card.status === "pending"}
                  onClick={() => setView({ screen: "withdraw", card })}
                  data-testid={`button-withdraw-${card.id}`}
                >
                  <ArrowUpRight className="w-4 h-4 mr-2" /> Withdraw
                </Button>
              </div>

              <Button
                variant={frozen ? "outline" : "secondary"}
                className="w-full h-11"
                onClick={() => freezeMutation.mutate(card.cardId)}
                disabled={freezeMutation.isPending || card.status === "pending"}
                data-testid={`button-freeze-${card.id}`}
              >
                {freezeMutation.isPending ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <Snowflake className="w-4 h-4 mr-2" />
                )}
                {frozen ? "Unfreeze Card" : "Freeze Card"}
              </Button>

              <Button
                variant="ghost"
                className="w-full h-11 text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={() => terminateMutation.mutate(card.cardId)}
                disabled={terminateMutation.isPending}
                data-testid={`button-terminate-${card.id}`}
              >
                {terminateMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Trash2 className="w-4 h-4 mr-2" />}
                Terminate Card
              </Button>
            </div>
          )}
        </div>
      </Layout>
    );
  }

  /* ── CREATE CARD SCREEN ── */
  if (view.screen === "create") {
    return (
      <Layout>
        <div className="max-w-md mx-auto space-y-5">
          <button onClick={() => setView({ screen: "list" })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <div>
            <h2 className="text-xl font-bold">Create Virtual Card</h2>
            <p className="text-sm text-muted-foreground mt-1">Choose your card currency type.</p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {(["USD", "NGN"] as const).map((curr) => (
              <button
                key={curr}
                onClick={() => setNewCurrency(curr)}
                className={`rounded-2xl border p-4 text-left transition-all ${newCurrency === curr ? "border-primary bg-primary/5 shadow-sm" : "border-border/60 bg-card hover:border-border"}`}
              >
                <CurrencyBadge currency={curr} />
                <p className="font-semibold text-sm text-foreground mt-2">
                  {curr === "USD" ? "USD Card" : "NGN Card"}
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {curr === "USD" ? "For global online payments" : "For local Nigerian payments"}
                </p>
              </button>
            ))}
          </div>

          <div className="rounded-xl border border-border/60 bg-muted/30 p-4 text-xs text-muted-foreground leading-relaxed">
            {newCurrency === "USD"
              ? "USD cards are powered by Allawee and funded from your wallet at the current NGN/USD rate plus our FX spread."
              : "NGN cards are funded directly from your wallet in Naira with no FX conversion."}
          </div>

          <Button
            className="w-full h-11"
            onClick={() => createMutation.mutate()}
            disabled={createMutation.isPending}
            data-testid="button-confirm-create"
          >
            {createMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Plus className="w-4 h-4 mr-2" />}
            Create {newCurrency} Card
          </Button>
        </div>
      </Layout>
    );
  }

  /* ── CARD LIST (HOME) ── */
  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">Virtual Cards</h1>
            <p className="text-muted-foreground text-sm mt-0.5">NGN & USD cards for online payments.</p>
          </div>
          {canCreate ? (
            <Button onClick={() => setView({ screen: "create" })} data-testid="button-create-card">
              <Plus className="w-4 h-4 mr-1" /> New
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground flex items-center gap-1">
              <Lock className="w-3 h-3" /> KYC needed
            </span>
          )}
        </div>

        {!canCreate && (
          <div className="flex gap-2.5 p-3.5 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800">
            <ShieldCheck className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <p className="text-xs text-amber-800 dark:text-amber-300">
              Complete your BVN verification to create virtual cards. <a href="/kyc" className="underline font-semibold">Verify now →</a>
            </p>
          </div>
        )}

        {isLoading ? (
          <div className="space-y-3">
            {[1, 2].map((i) => <Skeleton key={i} className="h-28 rounded-2xl" />)}
          </div>
        ) : safeCards.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-card p-10 flex flex-col items-center text-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center">
              <CreditCard className="w-6 h-6 text-primary" />
            </div>
            <div>
              <p className="font-semibold text-sm">No cards yet</p>
              <p className="text-xs text-muted-foreground mt-1">Create a USD or NGN virtual card for online payments.</p>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {safeCards.map((card) => (
              <button
                key={card.id}
                onClick={() => setView({ screen: "detail", card })}
                className="w-full rounded-2xl border border-border/60 bg-card px-4 py-4 flex items-center gap-4 shadow-sm hover:shadow-md transition-shadow text-left"
                data-testid={`card-row-${card.id}`}
              >
                {/* Mini card visual */}
                <div className={`w-12 h-8 rounded-lg flex items-center justify-center shrink-0 ${card.currency === "USD" ? "bg-gradient-to-br from-[#1a1a2e] to-[#16213e]" : "bg-gradient-to-br from-[#0f3460] to-[#533483]"}`}>
                  <CreditCard className="w-4 h-4 text-white/80" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    <p className="font-semibold text-sm text-foreground">{card.cardType} Card</p>
                    <CurrencyBadge currency={card.currency} />
                  </div>
                  <p className="text-xs text-muted-foreground font-mono">{card.maskedNumber || "•••• •••• •••• ••••"}</p>
                </div>
                <div className="text-right shrink-0">
                  <p className="font-bold text-sm text-foreground">
                    {card.currency === "USD" ? "$" : "₦"}{parseFloat(card.balance).toLocaleString()}
                  </p>
                  <StatusBadge status={card.status} />
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </Layout>
  );
}
