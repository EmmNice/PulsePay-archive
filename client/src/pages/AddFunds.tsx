import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  Wallet,
  RefreshCw,
  ArrowDownLeft,
  Copy,
  CheckCircle2,
  Building2,
  Loader2,
  Info,
  CreditCard,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

interface BankAccount {
  bankName: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
}

interface VirtualAccount {
  id: number;
  accountName: string;
  accountNumber: string;
  bankName: string;
  allAccounts?: string;
  createdAt?: string;
}

function copyText(text: string, toast: any) {
  navigator.clipboard.writeText(text).then(() => {
    toast({ title: "Copied!", description: text });
  }).catch(() => {
    toast({ title: "Copy failed", description: "Please copy manually", variant: "destructive" });
  });
}

function AccountCard({ acct, isFirst }: { acct: BankAccount; isFirst: boolean }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    copyText(acct.accountNumber, toast);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className={`rounded-2xl border p-4 ${isFirst ? "border-primary/40 bg-primary/5" : "border-border/60 bg-card"}`}>
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-xl bg-primary/10 flex items-center justify-center">
            <Building2 className="w-4 h-4 text-primary" />
          </div>
          <span className="font-semibold text-sm">{acct.bankName}</span>
        </div>
        {isFirst && <Badge variant="secondary" className="text-[10px]">Primary</Badge>}
      </div>
      <p className="text-xs text-muted-foreground mb-0.5">Account Number</p>
      <div className="flex items-center gap-2">
        <p className="font-mono text-lg font-bold tracking-widest text-foreground" data-testid={`text-account-number-${acct.bankCode}`}>
          {acct.accountNumber}
        </p>
        <button
          onClick={handleCopy}
          className="p-1.5 rounded-lg hover:bg-muted transition-colors"
          data-testid={`btn-copy-account-${acct.bankCode}`}
          title="Copy account number"
        >
          {copied ? <CheckCircle2 className="w-4 h-4 text-green-500" /> : <Copy className="w-4 h-4 text-muted-foreground" />}
        </button>
      </div>
      <p className="text-xs text-muted-foreground mt-1">Account Name: <span className="font-medium text-foreground">{acct.accountName}</span></p>
    </div>
  );
}

export default function AddFunds() {
  const { data: walletData, isLoading: walletLoading } = useWallet();
  const wallet = walletData as any;
  const { toast } = useToast();

  const handleRefreshBalance = async () => {
    await queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
    await queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
    toast({ title: "Balance refreshed" });
  };

  const { data: va, isLoading: vaLoading } = useQuery<VirtualAccount | null>({
    queryKey: ["/api/virtual-account"],
    queryFn: async () => {
      const res = await fetch("/api/virtual-account", { credentials: "include" });
      if (res.status === 404) return null;
      if (!res.ok) return null;
      return res.json();
    },
  });

  const createVaMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/virtual-account/create", {});
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/virtual-account"] });
      toast({ title: "Virtual account generated!", description: "You can now receive money directly to your PulsePay account." });
    },
    onError: (e: any) => {
      toast({ title: "Generation failed", description: e.message || "Please try again", variant: "destructive" });
    },
  });

  const bankAccounts: BankAccount[] = va?.allAccounts
    ? (() => {
        try { return JSON.parse(va.allAccounts); }
        catch { return [{ bankName: va.bankName, bankCode: "primary", accountNumber: va.accountNumber, accountName: va.accountName }]; }
      })()
    : va
    ? [{ bankName: va.bankName, bankCode: "primary", accountNumber: va.accountNumber, accountName: va.accountName }]
    : [];

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-8 space-y-5">
        <div>
          <h1 className="text-2xl font-bold">Add Funds</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Fund your wallet by transferring to your dedicated account number below.
          </p>
        </div>

        {/* Wallet Balance */}
        <div className="bg-card border border-border/60 rounded-2xl p-5 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center shrink-0">
              <Wallet className="w-6 h-6 text-primary" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">
                Wallet Balance
              </p>
              {walletLoading ? (
                <Skeleton className="h-7 w-28 mt-1" />
              ) : (
                <p className="text-2xl font-bold text-foreground" data-testid="text-current-balance">
                  ₦{Number(wallet?.balance ?? 0).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </p>
              )}
            </div>
          </div>
          <button
            onClick={handleRefreshBalance}
            className="p-2 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
            title="Refresh balance"
            data-testid="btn-refresh-balance"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>

        {/* Virtual Account Section */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-bold text-base">Your Bank Account Numbers</h2>
            {va && (
              <button
                onClick={handleRefreshBalance}
                className="text-xs text-primary font-medium hover:underline"
                data-testid="btn-refresh-va"
              >
                Refresh
              </button>
            )}
          </div>

          {vaLoading ? (
            <div className="space-y-3">
              {[1, 2].map((i) => <Skeleton key={i} className="h-24 w-full rounded-2xl" />)}
            </div>
          ) : bankAccounts.length > 0 ? (
            <>
              {bankAccounts.map((acct, idx) => (
                <AccountCard key={acct.accountNumber || idx} acct={acct} isFirst={idx === 0} />
              ))}

              {/* How it works */}
              <div className="flex gap-2.5 p-3.5 rounded-xl bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800">
                <Info className="w-4 h-4 text-blue-500 shrink-0 mt-0.5" />
                <div className="text-xs text-blue-700 dark:text-blue-300 leading-relaxed">
                  Transfer any amount to the account number(s) above from any Nigerian bank. Your wallet will be credited automatically within minutes.
                </div>
              </div>
            </>
          ) : (
            /* No virtual account yet */
            <div className="bg-card border border-dashed border-border rounded-2xl p-8 flex flex-col items-center text-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center">
                <CreditCard className="w-7 h-7 text-primary" />
              </div>
              <div>
                <h3 className="font-semibold text-base mb-1">Generate Your Account Number</h3>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  Get a dedicated Nigerian bank account number to fund your wallet instantly from any bank.
                </p>
              </div>
              <Button
                onClick={() => createVaMutation.mutate()}
                disabled={createVaMutation.isPending}
                className="w-full"
                data-testid="btn-generate-account"
              >
                {createVaMutation.isPending ? (
                  <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Generating...</>
                ) : (
                  "Generate Account Number"
                )}
              </Button>
            </div>
          )}
        </div>

        {/* Recent Top-ups */}
        <RecentTopups walletId={wallet?.id} />
      </div>
    </Layout>
  );
}

function RecentTopups({ walletId }: { walletId?: number }) {
  const { data: transactions, isLoading } = useQuery<any[]>({
    queryKey: ["/api/transactions"],
    enabled: !!walletId,
  });

  const topups = (transactions ?? [])
    .filter((tx: any) => tx.type === "topup" && tx.toWalletId === walletId)
    .slice(0, 5);

  if (isLoading) {
    return (
      <div className="bg-card border border-border/60 rounded-2xl p-5">
        <h3 className="font-semibold text-sm mb-4">Recent Top-ups</h3>
        <div className="space-y-3">
          {[1, 2].map(i => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton className="w-10 h-10 rounded-xl" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="h-3 w-24" />
              </div>
              <Skeleton className="h-5 w-16" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (!topups.length) return null;

  return (
    <div className="bg-card border border-border/60 rounded-2xl p-5">
      <h3 className="font-semibold text-sm mb-4">Recent Top-ups</h3>
      <div className="space-y-3">
        {topups.map((tx: any) => (
          <div key={tx.id} className="flex items-center gap-3" data-testid={`row-topup-${tx.id}`}>
            <div className="w-10 h-10 rounded-xl bg-green-100 dark:bg-green-900/20 flex items-center justify-center shrink-0">
              <ArrowDownLeft className="w-5 h-5 text-green-600 dark:text-green-400" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium truncate text-foreground">
                {tx.note ?? "Wallet top-up"}
              </p>
              <p className="text-xs text-muted-foreground">
                {tx.createdAt ? format(new Date(tx.createdAt), "MMM d, yyyy · h:mm a") : ""}
              </p>
            </div>
            <p className="text-sm font-bold text-green-600 dark:text-green-400 shrink-0" data-testid={`text-topup-amount-${tx.id}`}>
              +₦{Number(tx.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}
