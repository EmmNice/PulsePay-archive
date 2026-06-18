import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { CreditCard, Plus, Snowflake, Trash2, ArrowUpRight, ArrowDownLeft, Loader2, Lock } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";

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

function CardDisplay({ card }: { card: VirtualCard }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [fundAmount, setFundAmount] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");

  const frozen = card.status === "frozen";
  const terminated = card.status === "terminated";

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
    queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
  };

  const freezeMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/cards/${card.cardId}/${frozen ? "unfreeze" : "freeze"}`);
      return res.json();
    },
    onSuccess: () => {
      invalidate();
      toast({ title: frozen ? "Card unfrozen" : "Card frozen" });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const terminateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("DELETE", `/api/cards/${card.cardId}`);
      return res.json();
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "Card terminated" });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const fundMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/cards/${card.cardId}/fund`, { amountNgn: parseFloat(fundAmount) });
      return res.json();
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "Card funded" });
      setFundAmount("");
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const withdrawMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/cards/${card.cardId}/withdraw`, { amountUsd: parseFloat(withdrawAmount) });
      return res.json();
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "Funds withdrawn to wallet" });
      setWithdrawAmount("");
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  return (
    <Card className={`overflow-hidden ${terminated ? "opacity-50" : ""}`} data-testid={`card-virtual-${card.id}`}>
      {/* Card visual */}
      <div className={`relative p-5 min-h-[140px] ${frozen ? "bg-gradient-to-br from-slate-500 to-slate-700" : "bg-gradient-to-br from-primary to-primary/70"} text-white`}>
        {frozen && (
          <div className="absolute inset-0 bg-slate-900/40 flex items-center justify-center">
            <div className="flex items-center gap-2 bg-white/10 px-4 py-2 rounded-full">
              <Snowflake className="w-4 h-4" />
              <span className="text-sm font-medium">Frozen</span>
            </div>
          </div>
        )}
        <div className="flex items-start justify-between mb-8">
          <CreditCard className="w-8 h-8 opacity-80" />
          <div className="text-right">
            <p className="text-xs opacity-70">{card.cardType}</p>
            <p className="text-xs opacity-70">{card.currency}</p>
          </div>
        </div>
        <p className="font-mono text-lg tracking-widest">{card.maskedNumber || "•••• •••• •••• ••••"}</p>
        <div className="flex items-end justify-between mt-3">
          <div>
            <p className="text-xs opacity-70">Card Holder</p>
            <p className="text-sm font-medium">{card.nameOnCard || "—"}</p>
          </div>
          <div className="text-right">
            <p className="text-xs opacity-70">Expires</p>
            <p className="text-sm font-medium">
              {card.expiryMonth && card.expiryYear ? `${card.expiryMonth}/${card.expiryYear}` : "—/—"}
            </p>
          </div>
        </div>
      </div>

      <CardContent className="pt-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs text-muted-foreground">Balance</p>
            <p className="text-xl font-bold">${parseFloat(card.balance).toFixed(2)}</p>
          </div>
          <Badge variant={card.status === "active" ? "default" : card.status === "frozen" ? "secondary" : "destructive"}>
            {card.status}
          </Badge>
        </div>

        {!terminated && (
          <div className="grid grid-cols-2 gap-2">
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="outline" size="sm" disabled={frozen} data-testid={`button-fund-card-${card.id}`}>
                  <ArrowDownLeft className="w-3.5 h-3.5 mr-1" /> Fund
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader><DialogTitle>Fund Card</DialogTitle></DialogHeader>
                <div className="space-y-3 mt-2">
                  <Label>Amount in ₦ (converted to $)</Label>
                  <Input type="number" placeholder="e.g. 5000" value={fundAmount} onChange={(e) => setFundAmount(e.target.value)} />
                  <p className="text-xs text-muted-foreground">1.5% FX spread applied for conversion</p>
                  <Button className="w-full" onClick={() => fundMutation.mutate()} disabled={fundMutation.isPending || !fundAmount}>
                    {fundMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
                    Fund Card
                  </Button>
                </div>
              </DialogContent>
            </Dialog>

            <Dialog>
              <DialogTrigger asChild>
                <Button variant="outline" size="sm" disabled={frozen || parseFloat(card.balance) <= 0} data-testid={`button-withdraw-card-${card.id}`}>
                  <ArrowUpRight className="w-3.5 h-3.5 mr-1" /> Withdraw
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader><DialogTitle>Withdraw from Card</DialogTitle></DialogHeader>
                <div className="space-y-3 mt-2">
                  <Label>Amount in $ (to wallet at current rate)</Label>
                  <Input
                    type="number"
                    placeholder={`Max $${parseFloat(card.balance).toFixed(2)}`}
                    max={parseFloat(card.balance)}
                    value={withdrawAmount}
                    onChange={(e) => setWithdrawAmount(e.target.value)}
                  />
                  <Button className="w-full" onClick={() => withdrawMutation.mutate()} disabled={withdrawMutation.isPending || !withdrawAmount}>
                    {withdrawMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
                    Withdraw to Wallet
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        )}

        {!terminated && (
          <div className="flex gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="flex-1 text-muted-foreground"
              onClick={() => freezeMutation.mutate()}
              disabled={freezeMutation.isPending}
              data-testid={`button-freeze-card-${card.id}`}
            >
              <Snowflake className="w-3.5 h-3.5 mr-1" />
              {frozen ? "Unfreeze" : "Freeze"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="flex-1 text-destructive hover:text-destructive hover:bg-destructive/10"
              onClick={() => terminateMutation.mutate()}
              disabled={terminateMutation.isPending}
              data-testid={`button-terminate-card-${card.id}`}
            >
              <Trash2 className="w-3.5 h-3.5 mr-1" /> Terminate
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function VirtualCards() {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: cards = [], isLoading } = useQuery<VirtualCard[]>({
    queryKey: ["/api/cards"],
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/cards/create", { currency: "USD" });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
      toast({ title: "Card created!", description: "Your virtual USD card is ready." });
    },
    onError: (e: any) => {
      toast({ title: "Failed to create card", description: e.message, variant: "destructive" });
    },
  });

  const kycTier = (user as any)?.kycTier ?? 0;
  const canCreateCard = kycTier >= 1;
  const safeCards = Array.isArray(cards) ? cards : [];

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">Virtual Cards</h1>
            <p className="text-muted-foreground mt-1">Create and manage USD virtual cards for online payments.</p>
          </div>
          {canCreateCard ? (
            <Button onClick={() => createMutation.mutate()} disabled={createMutation.isPending} data-testid="button-create-card">
              {createMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Plus className="w-4 h-4 mr-2" />}
              New Card
            </Button>
          ) : (
            <Badge variant="secondary" className="text-xs flex items-center gap-1">
              <Lock className="w-3 h-3" /> Requires KYC
            </Badge>
          )}
        </div>

        {!canCreateCard && (
          <Card className="border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20">
            <CardContent className="flex items-start gap-3 pt-4 pb-4">
              <Lock className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">KYC Required</p>
                <p className="text-sm text-amber-700 dark:text-amber-400 mt-0.5">
                  Complete your BVN verification to create virtual cards. Go to{" "}
                  <a href="/kyc" className="underline font-medium">Verify Identity →</a>
                </p>
              </div>
            </CardContent>
          </Card>
        )}

        {isLoading ? (
          <div className="grid gap-4 sm:grid-cols-2">
            {[1, 2].map((i) => <Skeleton key={i} className="h-64 rounded-xl" />)}
          </div>
        ) : safeCards.length === 0 ? (
          <Card className="border-dashed">
            <CardContent className="flex flex-col items-center py-12 text-center">
              <CreditCard className="w-12 h-12 text-muted-foreground/40 mb-3" />
              <p className="font-semibold">No virtual cards yet</p>
              <p className="text-sm text-muted-foreground mt-1">Create a virtual USD card for online subscriptions and payments worldwide.</p>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            {safeCards.map((card) => <CardDisplay key={card.id} card={card} />)}
          </div>
        )}
      </div>
    </Layout>
  );
}
