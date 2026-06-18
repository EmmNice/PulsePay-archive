import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { useQuery } from "@tanstack/react-query";
import {
  Wallet,
  ChevronLeft,
  RefreshCw,
  ArrowDownLeft,
  Clock,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Link } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import { queryClient } from "@/lib/queryClient";

export default function AddFunds() {
  const { data: walletData, isLoading: walletLoading } = useWallet();
  const wallet = walletData as any;
  const { toast } = useToast();

  const handleRefreshBalance = async () => {
    await queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
    await queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
    toast({ title: "Balance refreshed" });
  };

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-16">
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
          Top up your wallet balance.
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

        {/* Coming Soon Card */}
        <div className="bg-card border border-border/60 rounded-2xl p-8 mb-4 flex flex-col items-center text-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center">
            <Clock className="w-7 h-7 text-primary" />
          </div>
          <div>
            <h2 className="font-semibold text-base mb-1">Funding Coming Soon</h2>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Wallet top-up via bank transfer will be available shortly. Please check back soon or contact support for assistance.
            </p>
          </div>
        </div>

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
