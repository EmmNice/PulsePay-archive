import { useState } from "react";
import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useMutation } from "@tanstack/react-query";
import {
  PlusCircle,
  Wallet,
  CheckCircle2,
  Info,
  ChevronLeft,
  Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Link } from "wouter";

const PRESETS = [500, 1000, 2000, 5000, 10000, 20000];

export default function AddFunds() {
  const { data: walletData, isLoading: walletLoading, refetch: refetchWallet } = useWallet();
  const wallet = walletData as any;
  const { toast } = useToast();

  const [amount, setAmount] = useState("");
  const [success, setSuccess] = useState(false);
  const [fundedAmount, setFundedAmount] = useState(0);
  const [newBalance, setNewBalance] = useState(0);

  const fundMutation = useMutation({
    mutationFn: async (amt: number) => {
      const res = await apiRequest("POST", "/api/wallet/fund", {
        amount: amt.toFixed(2),
        method: "manual",
      });
      return res.json();
    },
    onSuccess: async (_, amt) => {
      await queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      const freshWallet = await refetchWallet();
      setNewBalance(Number((freshWallet.data as any)?.balance ?? 0));
      setFundedAmount(amt);
      setSuccess(true);
      setAmount("");
    },
    onError: (err: any) => {
      toast({
        title: "Funding failed",
        description: err.message || "Something went wrong. Please try again.",
        variant: "destructive",
      });
    },
  });

  const parsedAmount = parseFloat(amount);
  const isValidAmount = !isNaN(parsedAmount) && parsedAmount >= 100 && parsedAmount <= 1_000_000;

  const handleFund = () => {
    if (!isValidAmount) return;
    fundMutation.mutate(parsedAmount);
  };

  // ── Success screen ──────────────────────────────────────────
  if (success) {
    return (
      <Layout>
        <div className="max-w-md mx-auto pt-4 pb-16 px-0 text-center">
          <div className="w-20 h-20 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center mx-auto mb-6">
            <CheckCircle2 className="w-10 h-10 text-green-500" />
          </div>
          <h2 className="text-2xl font-bold mb-2">Wallet Funded!</h2>
          <p className="text-muted-foreground mb-1">
            <span className="text-2xl font-bold text-green-600 dark:text-green-400">
              +₦{fundedAmount.toLocaleString()}
            </span>{" "}
            has been added to your wallet.
          </p>
          <p className="text-sm text-muted-foreground mb-8">
            New balance:{" "}
            <span className="font-bold text-foreground">₦{newBalance.toLocaleString()}</span>
          </p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <Button
              onClick={() => setSuccess(false)}
              variant="outline"
              className="rounded-xl"
              data-testid="btn-fund-again"
            >
              <PlusCircle className="w-4 h-4 mr-2" /> Fund Again
            </Button>
            <Link href="/dashboard">
              <Button className="rounded-xl w-full sm:w-auto" data-testid="btn-go-dashboard">
                Go to Dashboard
              </Button>
            </Link>
          </div>
        </div>
      </Layout>
    );
  }

  // ── Main screen ─────────────────────────────────────────────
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
          Top up your PayPulse wallet to pay for services.
        </p>

        {/* Current balance card */}
        <div className="bg-card border border-border/60 rounded-2xl p-5 mb-6 flex items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center shrink-0">
            <Wallet className="w-6 h-6 text-primary" />
          </div>
          <div>
            <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">
              Current Balance
            </p>
            {walletLoading ? (
              <Skeleton className="h-7 w-28 mt-1" />
            ) : (
              <p
                className="text-2xl font-bold text-foreground"
                data-testid="text-current-balance"
              >
                ₦{Number(wallet?.balance ?? 0).toLocaleString()}
              </p>
            )}
          </div>
        </div>

        {/* Amount input */}
        <div className="bg-card border border-border/60 rounded-2xl p-5 mb-4">
          <label className="block text-sm font-semibold mb-3">Enter Amount</label>
          <div className="relative mb-4">
            <span className="absolute left-4 top-1/2 -translate-y-1/2 text-lg font-bold text-muted-foreground select-none">
              ₦
            </span>
            <input
              type="number"
              min="100"
              max="1000000"
              step="50"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              onKeyDown={e => e.key === "Enter" && handleFund()}
              placeholder="0.00"
              className="w-full pl-9 pr-4 py-3.5 rounded-xl border border-border bg-muted/30 text-xl font-bold focus:outline-none focus:ring-2 focus:ring-primary/30 focus:bg-card transition-colors"
              data-testid="input-fund-amount"
            />
          </div>

          {/* Preset amounts */}
          <p className="text-xs text-muted-foreground font-medium mb-2">Quick amounts</p>
          <div className="grid grid-cols-3 gap-2">
            {PRESETS.map(preset => (
              <button
                key={preset}
                onClick={() => setAmount(preset.toString())}
                className={`py-2 rounded-xl text-sm font-semibold border transition-all ${
                  parsedAmount === preset
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-muted/50 border-border text-foreground hover:border-primary/50 hover:bg-primary/5"
                }`}
                data-testid={`btn-preset-${preset}`}
              >
                ₦{preset.toLocaleString()}
              </button>
            ))}
          </div>
        </div>

        {/* Test mode notice */}
        <div className="flex items-start gap-3 px-4 py-3 rounded-xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800/50 mb-6">
          <Info className="w-4 h-4 text-blue-500 mt-0.5 shrink-0" />
          <p className="text-xs text-blue-700 dark:text-blue-300 leading-relaxed">
            <span className="font-semibold">Test mode:</span> Funds are credited instantly.
            Real payment gateway (Paystack / Flutterwave) coming soon.
          </p>
        </div>

        {/* Submit button */}
        <Button
          onClick={handleFund}
          disabled={!isValidAmount || fundMutation.isPending}
          className="w-full h-13 rounded-xl text-base font-bold"
          style={{ height: "52px" }}
          data-testid="btn-fund-submit"
        >
          {fundMutation.isPending ? (
            <>
              <Loader2 className="w-5 h-5 mr-2 animate-spin" />
              Processing...
            </>
          ) : (
            <>
              <PlusCircle className="w-5 h-5 mr-2" />
              Add ₦{isValidAmount ? parsedAmount.toLocaleString() : "0"} to Wallet
            </>
          )}
        </Button>

        {amount && !isValidAmount && (
          <p className="text-xs text-destructive text-center mt-2" data-testid="text-amount-error">
            {parsedAmount < 100
              ? "Minimum amount is ₦100"
              : "Maximum amount is ₦1,000,000"}
          </p>
        )}
      </div>
    </Layout>
  );
}
