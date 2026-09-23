import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  Wallet,
  RefreshCw,
  ArrowDownLeft,
  Copy,
  CheckCircle2,
  Loader2,
  Info,
  CreditCard,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { formatDate } from "@/lib/formatDate";
import { queryClient, apiRequest, API_BASE } from "@/lib/queryClient";
import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CurrencyInput } from "@/components/CurrencyInput";
import { toUserMessage } from "@/lib/errors";

import { copyText } from "@/lib/clipboard";
import { BankLogo } from "@/components/brand/BankLogo";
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
  bankCode?: string | null;
  /**
   * Monnify-era column, no longer rendered — see the note in the component.
   *
   * Kept on the type because the server still returns it, so declaring it is honest
   * about the response shape. Nothing reads it.
   */
  allAccounts?: string;
  createdAt?: string;
}

/**
 * Copy-and-tell, for the account numbers on this screen.
 *
 * Named `copyAndToast` rather than `copyText` because the shared clipboard helper owns that
 * name now — this is the toast wrapper around it, not the copy itself.
 */
function copyAndToast(text: string, toast: any) {
  copyText(text).then(() => {
    toast({ title: "Copied!", description: text });
  }).catch(() => {
    toast({ title: "Copy failed", description: text, variant: "destructive" });
  });
}

function AccountCard({ acct, isFirst }: { acct: BankAccount; isFirst: boolean }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    copyAndToast(acct.accountNumber, toast);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className={`rounded-2xl border p-4 ${isFirst ? "border-primary/40 bg-primary/5" : "border-border/60 bg-card"}`}>
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2 min-w-0">
          {/*
            The bank's own tile, replacing a generic building icon that was identical for every
            account. A customer with two funding accounts had no way to tell them apart at a
            glance except by reading — and this card exists to be glanced at and copied from.
            `bankCode` is nullable on `virtual_accounts`, which is fine: `BankLogo` resolves on
            the name and falls back to a neutral tile.
          */}
          <BankLogo code={acct.bankCode} name={acct.bankName} size="sm" decorative />
          <span className="font-semibold text-sm truncate">{acct.bankName}</span>
        </div>
        {isFirst && <Badge variant="secondary" className="text-micro">Primary</Badge>}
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
          {copied ? <CheckCircle2 className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4 text-muted-foreground" />}
        </button>
      </div>
      <p className="text-xs text-muted-foreground mt-1">Account Name: <span className="font-medium text-foreground">{acct.accountName}</span></p>
    </div>
  );
}

function PayWithCard({ walletId }: { walletId?: number }) {
  const { toast } = useToast();
  const [amount, setAmount] = useState("");
  const quickAmounts = [1000, 2000, 5000, 10000, 20000, 50000];

  const initMutation = useMutation({
    mutationFn: async (amt: number) => {
      const res = await apiRequest("POST", "/api/flutterwave/initialize", { amount: amt });
      return res.json();
    },
    onSuccess: (data: any) => {
      if (data.authorization_url) {
        window.location.href = data.authorization_url;
      } else {
        toast({ title: "Error", description: "Could not open payment page", variant: "destructive" });
      }
    },
    onError: (e: any) => {
      toast({ title: "Payment failed", description: toUserMessage(e, "bill"), variant: "destructive" });
    },
  });

  const handlePay = () => {
    const amt = parseFloat(amount);
    if (!amt || amt < 100) {
      toast({ title: "Minimum ₦100", description: "Enter at least ₦100 to continue", variant: "destructive" });
      return;
    }
    initMutation.mutate(amt);
  };

  return (
    <div className="rounded-2xl border border-border/60 bg-card p-5 space-y-4">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-success-surface flex items-center justify-center shrink-0">
          <CreditCard className="w-5 h-5 text-success" />
        </div>
        <div>
          <p className="font-semibold text-sm">Pay with Debit / Credit Card</p>
          {/* No processor named: which gateway clears the card is our arrangement,
              not something the customer chose or can act on. */}
          <p className="text-xs text-muted-foreground">Instant funding — all Nigerian cards accepted</p>
        </div>
      </div>

      <div className="space-y-3">
        {/*
          The shared amount field — see components/CurrencyInput.tsx.

          What was here: `type="number"` with a hand-positioned `₦` glyph absolutely placed over
          a `pl-8` input. `type="number"` cannot render thousand separators at all — a browser
          rejects "20,000" as an invalid value and silently blanks the field — so this deposit
          amount was the one figure on the screen shown without them, directly above quick-amount
          buttons that print "₦5k". It also carried a spinner and a scroll-wheel gesture that can
          change an amount by accident on a trackpad.
        */}
        {/*
          No height or weight classes passed: `text-base font-semibold` is already the
          component's default for the input, and the field row's height is owned by the
          component so every amount field on the site is the same size.
        */}
        <CurrencyInput
          value={amount}
          onChangeValue={setAmount}
          placeholder="Enter amount"
          aria-label="Amount to deposit"
          data-testid="input-card-amount"
        />

        <div className="grid grid-cols-3 gap-2">
          {quickAmounts.map((amt) => (
            <button
              key={amt}
              onClick={() => setAmount(String(amt))}
              className={`py-2 rounded-xl border text-xs font-semibold transition-all ${
                amount === String(amt)
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border/60 hover:bg-muted text-foreground"
              }`}
              data-testid={`btn-quick-${amt}`}
            >
              ₦{amt >= 1000 ? `${amt / 1000}k` : amt}
            </button>
          ))}
        </div>

        <Button
          className="w-full h-11 bg-success hover:bg-success/90 text-success-foreground"
          onClick={handlePay}
          disabled={!amount || parseFloat(amount) < 100 || initMutation.isPending}
          data-testid="btn-pay-with-card"
        >
          {initMutation.isPending ? (
            <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Opening payment...</>
          ) : (
            <><CreditCard className="w-4 h-4 mr-2" /> Pay ₦{amount ? Number(amount).toLocaleString("en-NG") : "0"}</>
          )}
        </Button>

        <p className="text-caption text-center text-muted-foreground">
          Secured payment · 256-bit SSL encryption
        </p>
      </div>
    </div>
  );
}

export default function AddFunds() {
  const { data: walletData, isLoading: walletLoading } = useWallet();
  const wallet = walletData as any;
  const { toast } = useToast();

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const success = params.get("success");
    const error = params.get("error");
    const amount = params.get("amount");

    if (success === "card") {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({
        title: "Payment successful",
        description: amount
          ? `₦${Number(amount).toLocaleString("en-NG")} has been added to your wallet.`
          : "Your wallet has been funded.",
      });
      window.history.replaceState({}, "", "/add-funds");
    } else if (error) {
      const msgs: Record<string, string> = {
        payment_failed: "Payment was not completed. Please try again.",
        payment_cancelled: "Payment was cancelled. Nothing has been charged.",
        missing_reference: "We couldn't confirm that payment automatically. If you were charged, your wallet will update shortly — check your balance in a moment.",
        server_error: "Something went wrong. Contact support if your card was charged.",
        not_configured: "Card payment is currently unavailable.",
        /*
         * The customer's card WAS charged but the credit was refused by their balance cap. This must
         * never read as a plain failure — it says the money is safe and how to unlock it.
         */
        kyc_balance_cap: "Your payment went through, but it would take your balance past your current limit. Complete the next KYC level to raise it — your funds are safe and support can help.",
      };
      toast({
        title: "Payment not completed",
        description: msgs[error] ?? "Please try again.",
        variant: "destructive",
      });
      window.history.replaceState({}, "", "/add-funds");
    }
  }, []);

  const handleRefreshBalance = async () => {
    await queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
    await queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
    toast({ title: "Balance refreshed" });
  };

  const { data: va, isLoading: vaLoading } = useQuery<VirtualAccount | null>({
    queryKey: ["/api/virtual-account"],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/api/virtual-account`, { credentials: "include" });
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
      toast({ title: "Generation failed", description: toUserMessage(e, "bill"), variant: "destructive" });
    },
  });

  /*
   * ONE account, from the canonical record. `allAccounts` is no longer parsed here.
   *
   * NOTE: this page is currently UNROUTED — `/add-funds` renders `FundWallet` — so this
   * is defence in depth rather than a live fix. It is corrected anyway because the bug
   * would come back the moment anyone routed it.
   *
   * It used to `JSON.parse(va.allAccounts)` with no validation and render each element as
   * its own fundable account, badging the FIRST element "Primary". `all_accounts` is a
   * Monnify-era column: it held the several *collection* banks that provider returned for
   * one reference. 9PSB returns exactly one wallet. So on a legacy record this rendered
   * the retired provider's Wema account as a real, copyable, fundable account number —
   * and called it Primary.
   *
   * `bankCode: "primary"` was also client-invented: a fabricated routing identifier
   * attached to a real account number. The server's own bank code is used instead.
   */
  const bankAccounts: BankAccount[] = va
    ? [{
        bankName: va.bankName,
        bankCode: va.bankCode || "",
        accountNumber: va.accountNumber,
        accountName: va.accountName,
      }]
    : [];

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-8 space-y-5">
        <div>
          <h1 className="text-2xl font-bold">Add Funds</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Choose how you'd like to fund your wallet.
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

        {/* Pay with Card (Flutterwave) */}
        <PayWithCard walletId={wallet?.id} />

        {/* Divider */}
        <div className="flex items-center gap-3">
          <div className="flex-1 h-px bg-border" />
          <span className="text-xs text-muted-foreground font-medium">or transfer via bank</span>
          <div className="flex-1 h-px bg-border" />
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
              <div className="flex gap-2.5 p-3.5 rounded-xl bg-info-surface border border-info/30">
                <Info className="w-4 h-4 text-info shrink-0 mt-0.5" />
                <div className="text-xs text-info leading-relaxed">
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
            <div className="w-10 h-10 rounded-xl bg-money-in-surface flex items-center justify-center shrink-0">
              <ArrowDownLeft className="w-5 h-5 text-money-in" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium truncate text-foreground">
                {tx.note ?? "Wallet top-up"}
              </p>
              <p className="text-xs text-muted-foreground">
                {tx.createdAt ? formatDate(tx.createdAt, "MMM d, yyyy · h:mm a") : ""}
              </p>
            </div>
            <p className="text-sm font-bold text-money-in shrink-0" data-testid={`text-topup-amount-${tx.id}`}>
              +₦{Number(tx.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}
