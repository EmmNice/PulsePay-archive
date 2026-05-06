import { useState } from "react";
import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import {
  Wallet,
  Copy,
  CheckCheck,
  ChevronLeft,
  RefreshCw,
  ArrowDownLeft,
  Building2,
  Hash,
  User,
  Info,
  AlertCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Link } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";

interface VirtualAccount {
  id: number;
  userId: string;
  accountNumber: string;
  accountName: string;
  bankName: string;
  bankCode: string;
  paystackCustomerCode: string;
  createdAt: string;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const { toast } = useToast();

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast({ title: `${label} copied!` });
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({ title: "Copy failed", description: "Please copy manually.", variant: "destructive" });
    }
  };

  return (
    <button
      onClick={handleCopy}
      className="p-2 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
      title={`Copy ${label}`}
      data-testid={`btn-copy-${label.toLowerCase().replace(/\s/g, "-")}`}
    >
      {copied ? (
        <CheckCheck className="w-4 h-4 text-green-500" />
      ) : (
        <Copy className="w-4 h-4" />
      )}
    </button>
  );
}

export default function AddFunds() {
  const { data: walletData, isLoading: walletLoading } = useWallet();
  const wallet = walletData as any;
  const { toast } = useToast();

  const {
    data: virtualAccount,
    isLoading: vaLoading,
    error: vaError,
    refetch: refetchVA,
    isFetching: vaFetching,
  } = useQuery<VirtualAccount>({
    queryKey: ["/api/virtual-account"],
    retry: 1,
  });

  const handleRefreshBalance = async () => {
    await queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
    await queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
    toast({ title: "Balance refreshed" });
  };

  const isLoading = vaLoading || walletLoading;

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-16">
        {/* Back */}
        <Link href="/dashboard">
          <button
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-6 transition-colors"
            data-testid="btn-back"
          >
            <ChevronLeft className="w-4 h-4" /> Back to Dashboard
          </button>
        </Link>

        <h1 className="text-2xl font-bold mb-1">Add Funds</h1>
        <p className="text-muted-foreground text-sm mb-6">
          Transfer money to your unique virtual account to top up your wallet instantly.
        </p>

        {/* Wallet Balance */}
        <div className="bg-card border border-border/60 rounded-2xl p-5 mb-4 flex items-center justify-between">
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

        {/* Virtual Account Card */}
        <div className="bg-card border border-border/60 rounded-2xl p-5 mb-4">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-semibold text-base">Your Virtual Account</h2>
            {virtualAccount && (
              <Badge variant="secondary" className="text-xs bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 border-0">
                Active
              </Badge>
            )}
          </div>

          {isLoading ? (
            <div className="space-y-4">
              <div className="flex items-center gap-3">
                <Skeleton className="w-10 h-10 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3 w-20" />
                  <Skeleton className="h-5 w-32" />
                </div>
              </div>
              <div className="flex items-center gap-3">
                <Skeleton className="w-10 h-10 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3 w-24" />
                  <Skeleton className="h-5 w-36" />
                </div>
              </div>
              <div className="flex items-center gap-3">
                <Skeleton className="w-10 h-10 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3 w-16" />
                  <Skeleton className="h-5 w-28" />
                </div>
              </div>
            </div>
          ) : vaError ? (
            <div className="flex flex-col items-center py-4 gap-3 text-center">
              <div className="w-12 h-12 rounded-2xl bg-destructive/10 flex items-center justify-center">
                <AlertCircle className="w-6 h-6 text-destructive" />
              </div>
              <div>
                <p className="font-medium text-sm text-foreground mb-0.5">
                  {(vaError as any)?.message?.includes("PAYSTACK_SECRET_KEY")
                    ? "Payment gateway not configured"
                    : "Could not load virtual account"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {(vaError as any)?.message?.includes("PAYSTACK_SECRET_KEY")
                    ? "The Paystack API key has not been added yet. Please contact support."
                    : "Please try again. If the issue persists, contact support."}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => refetchVA()}
                disabled={vaFetching}
                className="rounded-xl"
                data-testid="btn-retry-va"
              >
                {vaFetching ? (
                  <RefreshCw className="w-3.5 h-3.5 mr-1.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                )}
                Try again
              </Button>
            </div>
          ) : virtualAccount ? (
            <div className="space-y-3">
              {/* Bank Name */}
              <div className="flex items-center gap-3 p-3 rounded-xl bg-muted/40">
                <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                  <Building2 className="w-4 h-4 text-primary" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">Bank</p>
                  <p className="font-semibold text-foreground truncate" data-testid="text-bank-name">
                    {virtualAccount.bankName}
                  </p>
                </div>
                <CopyButton value={virtualAccount.bankName} label="Bank name" />
              </div>

              {/* Account Number */}
              <div className="flex items-center gap-3 p-3 rounded-xl bg-muted/40">
                <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                  <Hash className="w-4 h-4 text-primary" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">Account Number</p>
                  <p className="font-bold text-lg tracking-widest text-foreground" data-testid="text-account-number">
                    {virtualAccount.accountNumber}
                  </p>
                </div>
                <CopyButton value={virtualAccount.accountNumber} label="Account number" />
              </div>

              {/* Account Name */}
              <div className="flex items-center gap-3 p-3 rounded-xl bg-muted/40">
                <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                  <User className="w-4 h-4 text-primary" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">Account Name</p>
                  <p className="font-semibold text-foreground truncate" data-testid="text-account-name">
                    {virtualAccount.accountName}
                  </p>
                </div>
                <CopyButton value={virtualAccount.accountName} label="Account name" />
              </div>
            </div>
          ) : null}
        </div>

        {/* How it works */}
        <div className="flex items-start gap-3 px-4 py-3 rounded-xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800/50 mb-4">
          <Info className="w-4 h-4 text-blue-500 mt-0.5 shrink-0" />
          <div className="text-xs text-blue-700 dark:text-blue-300 leading-relaxed space-y-1">
            <p className="font-semibold">How to fund your wallet</p>
            <p>1. Copy your account number above.</p>
            <p>2. Open your bank app and send any amount to this account.</p>
            <p>3. Your PulsePay wallet is credited automatically within seconds.</p>
            <p className="text-blue-500 dark:text-blue-400">This account is unique to you — transfers from any Nigerian bank are accepted.</p>
          </div>
        </div>

        {/* Recent Topups */}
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
