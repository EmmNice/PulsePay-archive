import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { Copy, Check, Building2, CreditCard, RefreshCw, Landmark } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useState } from "react";

interface VirtualAccount {
  id: number;
  accountName: string;
  accountNumber: string;
  bankName: string;
  bankCode?: string;
  allAccounts?: string;
  currencyCode: string;
  isActive: boolean;
}

interface ParsedAccount {
  bankName: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
}

export default function FundWallet() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const { data: virtualAccount, isLoading, error } = useQuery<VirtualAccount>({
    queryKey: ["/api/virtual-account"],
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/virtual-account/create");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/virtual-account"] });
      toast({ title: "Account created!", description: "Your dedicated Wema Bank account is ready." });
    },
    onError: (e: any) => {
      toast({ title: "Failed to create account", description: e.message, variant: "destructive" });
    },
  });

  function copyToClipboard(text: string, idx: number) {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedIdx(idx);
      toast({ title: "Copied!", description: "Account number copied." });
      setTimeout(() => setCopiedIdx(null), 2000);
    });
  }

  const allAccounts: ParsedAccount[] = (() => {
    if (!virtualAccount?.allAccounts) return [];
    try { return JSON.parse(virtualAccount.allAccounts); } catch { return []; }
  })();

  const accounts: ParsedAccount[] = allAccounts.length > 0
    ? allAccounts
    : virtualAccount
      ? [{ bankName: virtualAccount.bankName, bankCode: virtualAccount.bankCode || "", accountNumber: virtualAccount.accountNumber, accountName: virtualAccount.accountName }]
      : [];

  const wemaAccounts = accounts.filter(a => a.bankName?.toLowerCase().includes("wema") || a.bankCode === "035");
  const displayAccounts = wemaAccounts.length > 0 ? wemaAccounts : accounts;

  const hasAccount = !!virtualAccount && !(error as any);

  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5">

        {/* Loading skeleton */}
        {isLoading && (
          <div className="space-y-3">
            <Skeleton className="h-[140px] w-full rounded-2xl" />
            <Skeleton className="h-12 w-full rounded-2xl" />
          </div>
        )}

        {/* No account yet — generate */}
        {!isLoading && !hasAccount && (
          <div className="rounded-2xl border border-border/60 bg-card p-6 text-center space-y-4">
            <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto">
              <Landmark className="w-7 h-7 text-primary" />
            </div>
            <div>
              <p className="font-bold text-base text-foreground">Get Your Bank Account</p>
              <p className="text-sm text-muted-foreground mt-1">
                Generate a dedicated Wema Bank account number. Transfer any amount from any bank to fund your wallet instantly.
              </p>
            </div>
            <Button
              onClick={() => createMutation.mutate()}
              disabled={createMutation.isPending}
              className="w-full rounded-xl"
              data-testid="button-create-virtual-account"
            >
              {createMutation.isPending
                ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" /> Creating...</>
                : <><Building2 className="w-4 h-4 mr-2" /> Generate Account Number</>}
            </Button>
          </div>
        )}

        {/* Account available */}
        {!isLoading && hasAccount && displayAccounts.map((acct, idx) => (
          <div
            key={idx}
            className="rounded-2xl border border-border/60 bg-card overflow-hidden"
            data-testid={`fund-wallet-card-${idx}`}
          >
            {/* Bank header */}
            <div className="flex items-center gap-3 px-5 pt-5 pb-4 border-b border-border/40">
              <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                <Building2 className="w-5 h-5 text-primary" />
              </div>
              <div className="flex-1">
                <p className="font-bold text-sm text-foreground">{acct.bankName || "Wema Bank"}</p>
                <p className="text-xs text-muted-foreground">Bank Transfer · Instant · No fees</p>
              </div>
            </div>

            {/* Account details */}
            <div className="px-5 py-4 space-y-3">
              <div>
                <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1">Account Number</p>
                <div className="flex items-center justify-between">
                  <p
                    className="text-2xl font-bold tracking-[0.15em] font-mono text-foreground"
                    data-testid={`text-account-number-${idx}`}
                  >
                    {acct.accountNumber}
                  </p>
                  <button
                    onClick={() => copyToClipboard(acct.accountNumber, idx)}
                    className="flex items-center gap-1.5 text-xs font-semibold text-primary bg-primary/10 hover:bg-primary/20 px-3 py-1.5 rounded-lg transition-colors"
                    data-testid={`button-copy-account-${idx}`}
                  >
                    {copiedIdx === idx
                      ? <><Check className="w-3.5 h-3.5" /> Copied</>
                      : <><Copy className="w-3.5 h-3.5" /> Copy</>}
                  </button>
                </div>
              </div>
              <div>
                <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1">Account Name</p>
                <p className="font-semibold text-sm text-foreground">{acct.accountName}</p>
              </div>
            </div>

            {/* Tips */}
            <div className="bg-muted/40 border-t border-border/30 px-5 py-3">
              <p className="text-xs text-muted-foreground leading-relaxed">
                Transfer from any bank app or USSD · Wallet credited within 1–5 minutes · Account number is permanent
              </p>
            </div>
          </div>
        ))}

        {/* Fund via ATM Card */}
        <button
          onClick={() => toast({ title: "Coming soon", description: "Card funding via Paystack will be available shortly." })}
          className="w-full flex items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed border-primary/30 bg-primary/5 hover:bg-primary/10 hover:border-primary/50 transition-all py-4 text-sm font-semibold text-primary active:scale-[0.98]"
          data-testid="button-fund-atm-card"
        >
          <CreditCard className="w-4 h-4" />
          Fund via ATM Card
        </button>

      </div>
    </Layout>
  );
}
