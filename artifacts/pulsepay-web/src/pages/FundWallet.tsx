import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { Copy, Check, Building2, CreditCard, RefreshCw, Landmark, ArrowRight, CheckCircle2, AlertCircle, Loader2, X } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useState } from "react";
import { CurrencyInput } from "@/components/CurrencyInput";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toUserMessage } from "@/lib/errors";

import { copyText } from "@/lib/clipboard";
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

const QUICK_AMOUNTS = [500, 1000, 2000, 5000, 10000, 20000];

export default function FundWallet() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  // Card funding modal state
  const [showCardModal, setShowCardModal] = useState(false);
  const [cardAmount, setCardAmount] = useState("");
  const [cardStep, setCardStep] = useState<"enter" | "confirm" | "processing" | "success">("enter");
  const [cardResult, setCardResult] = useState<{ amount: number; newBalance: string } | null>(null);
  const [cardError, setCardError] = useState("");
  const [pendingRef, setPendingRef] = useState<{ reference: string; amount: number; testMode: boolean } | null>(null);

  // The card fee comes from the payment provider; the customer pays it on top and the wallet
  // receives the amount entered.
  const cardAmountValue = parseFloat(cardAmount);
  const feeEnabled = showCardModal && cardStep === "enter" && Number.isFinite(cardAmountValue) && cardAmountValue >= 100 && cardAmountValue <= 1_000_000;
  const { data: cardFeeData, isError: cardFeeError } = useQuery<{ amount: number; fee: number; total: number }>({
    queryKey: [`/api/wallet/fund-card/fee?amount=${cardAmountValue}`],
    enabled: feeEnabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const cardFee = feeEnabled && cardFeeData && cardFeeData.amount === cardAmountValue ? cardFeeData : null;
  const naira = (n: number) => `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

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
      toast({ title: "Account created!", description: "Your dedicated bank account is ready." });
    },
    onError: (e: any) => {
      toast({ title: "Failed to create account", description: toUserMessage(e, "bill"), variant: "destructive" });
    },
  });

  const initMutation = useMutation({
    mutationFn: async (amount: number) => {
      const res = await apiRequest("POST", "/api/wallet/fund-card/initialize", { amount });
      if (!res.ok) { const d = await res.json(); throw new Error(d.message || "Failed to initialize"); }
      return res.json() as Promise<{ testMode: boolean; reference: string; amount: number; authorizationUrl?: string; publicKey?: string }>;
    },
    onSuccess: (data) => {
      setPendingRef({ reference: data.reference, amount: data.amount, testMode: data.testMode });
      if (data.testMode) {
        setCardStep("confirm");
      } else if (data.authorizationUrl) {
        // Open the hosted Flutterwave checkout in a new tab; user returns and clicks "I've paid"
        window.open(data.authorizationUrl, "_blank");
        setCardStep("confirm");
      }
    },
    onError: (e: any) => setCardError(e.message || "Initialization failed"),
  });

  const verifyMutation = useMutation({
    mutationFn: async ({ reference, amount }: { reference: string; amount: number }) => {
      const res = await apiRequest("POST", "/api/wallet/fund-card/verify", { reference, amount });
      if (!res.ok) { const d = await res.json(); throw new Error(d.message || "Verification failed"); }
      return res.json() as Promise<{ success: boolean; amount: number; newBalance: string }>;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      setCardResult({ amount: data.amount, newBalance: data.newBalance });
      setCardStep("success");
    },
    onError: (e: any) => {
      setCardError(e.message || "Payment verification failed");
      setCardStep("confirm");
    },
  });

  function openCardModal() {
    setCardAmount("");
    setCardStep("enter");
    setCardError("");
    setCardResult(null);
    setPendingRef(null);
    setShowCardModal(true);
  }

  function closeCardModal() {
    if (verifyMutation.isPending || initMutation.isPending) return;
    setShowCardModal(false);
  }

  function handleInitialize() {
    const amt = parseFloat(cardAmount);
    if (!amt || isNaN(amt) || amt < 100) { setCardError("Minimum amount is ₦100"); return; }
    if (amt > 1_000_000) { setCardError("Maximum is ₦1,000,000 per transaction"); return; }
    setCardError("");
    initMutation.mutate(amt);
  }

  function handleVerify() {
    if (!pendingRef) return;
    setCardError("");
    setCardStep("processing");
    verifyMutation.mutate({ reference: pendingRef.reference, amount: pendingRef.amount });
  }

  function copyToClipboard(text: string, idx: number) {
    copyText(text)
      .then(() => {
        setCopiedIdx(idx);
        toast({ title: "Copied!", description: "Account number copied." });
        setTimeout(() => setCopiedIdx(null), 2000);
      })
      // Same reasoning as the dashboard copy button: this is a funding blocker, so the
      // fallback shows the number instead of failing silently.
      .catch(() => {
        toast({
          title: "Could not copy automatically",
          description: `Your account number is ${text}`,
          variant: "destructive",
        });
      });
  }

  /*
   * ONE account, from the canonical record. `allAccounts` is no longer rendered.
   *
   * This used to `JSON.parse(virtualAccount.allAccounts)` with no validation and render
   * each element as its own fundable account card, falling back to the top-level record
   * only when the array was empty or unparseable.
   *
   * `all_accounts` is a Monnify-era column. It existed because that provider returned
   * several *collection* banks for one reference — shared accounts, with the payer
   * identified by a transaction reference. 9PSB returns exactly one wallet, so
   * provisioning writes a single-element array and the column's meaning changed
   * underneath the readers without a data migration.
   *
   * So on a legacy record this loop rendered the retired provider's Wema account as a
   * real, copyable, fundable account number — the exact defect reported. It was the last
   * client-side surface where a legacy row could still reach a customer, and it bypassed
   * the top-level `bankName` the server normalises.
   *
   * The server is now provider-scoped (`GET /api/virtual-account` returns only an active
   * 9PSB record), so the canonical fields are authoritative and are the only thing
   * displayed. Bank name, account name and number therefore always come from the SAME
   * record and cannot describe different accounts.
   */
  const accounts: ParsedAccount[] = virtualAccount
    ? [{
        bankName: virtualAccount.bankName,
        bankCode: virtualAccount.bankCode || "",
        accountNumber: virtualAccount.accountNumber,
        accountName: virtualAccount.accountName,
      }]
    : [];

  /*
   * REMOVED: a filter that preferred a Wema Bank account over every other one.
   *
   * It read:
   *
   *     const wemaAccounts = accounts.filter(a =>
   *       a.bankName?.toLowerCase().includes("wema") || a.bankCode === "035");
   *     const displayAccounts = wemaAccounts.length > 0 ? wemaAccounts : accounts;
   *
   * That is left over from a previous provisioning provider whose accounts were
   * issued through Wema. It hid every other account whenever a Wema one existed,
   * and it is the same defect already recorded in docs/design/02-design-system.md:
   * "Dashboard.tsx and FundWallet.tsx displayed 'Wema Bank' for the customer's own
   * account in four places. 9PSB is the sole issuing bank ... A customer funding
   * from another app would have been sent to the wrong institution." The hardcoded
   * labels were removed then; this filter survived and could still put the wrong
   * institution in front of a customer about to send real money to it.
   *
   * The bank name is now whatever the server says it is, for every account on the
   * record, and the server is the only thing that decides it.
   */
  const displayAccounts = accounts;
  const hasAccount = !!virtualAccount && !(error as any);

  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5">

        {isLoading && (
          <div className="space-y-3">
            <Skeleton className="h-[140px] w-full rounded-2xl" />
            <Skeleton className="h-12 w-full rounded-2xl" />
          </div>
        )}

        {!isLoading && !hasAccount && (
          <div className="rounded-2xl border border-border/60 bg-card p-6 text-center space-y-4">
            <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto">
              <Landmark className="w-7 h-7 text-primary" />
            </div>
            <div>
              <p className="font-bold text-base text-foreground">Get Your Bank Account</p>
              <p className="text-sm text-muted-foreground mt-1">
                Generate a dedicated account number for your wallet. Transfer any amount from any bank to fund your wallet instantly.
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

        {!isLoading && hasAccount && displayAccounts.map((acct, idx) => (
          <div key={idx} className="rounded-2xl border border-border/60 bg-card overflow-hidden" data-testid={`fund-wallet-card-${idx}`}>
            <div className="flex items-center gap-3 px-5 pt-5 pb-4 border-b border-border/40">
              <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                <Building2 className="w-5 h-5 text-primary" />
              </div>
              <div className="flex-1">
                {/* Real bank name when we have one — it is where the money lands.
                    The fallback names no vendor. */}
                <p className="font-bold text-sm text-foreground">{acct.bankName || "PulsePay"}</p>
                <p className="text-xs text-muted-foreground">Bank Transfer · Instant · No fees</p>
              </div>
            </div>
            <div className="px-5 py-4 space-y-3">
              <div>
                <p className="text-micro font-semibold text-muted-foreground uppercase tracking-widest mb-1">Account Number</p>
                <div className="flex items-center justify-between">
                  <p className="text-2xl font-bold tracking-[0.15em] font-mono text-foreground" data-testid={`text-account-number-${idx}`}>
                    {acct.accountNumber}
                  </p>
                  <button
                    onClick={() => copyToClipboard(acct.accountNumber, idx)}
                    className="flex items-center gap-1.5 text-xs font-semibold text-primary bg-primary/10 hover:bg-primary/20 px-3 py-1.5 rounded-lg transition-colors"
                    data-testid={`button-copy-account-${idx}`}
                  >
                    {copiedIdx === idx ? <><Check className="w-3.5 h-3.5" /> Copied</> : <><Copy className="w-3.5 h-3.5" /> Copy</>}
                  </button>
                </div>
              </div>
              <div>
                <p className="text-micro font-semibold text-muted-foreground uppercase tracking-widest mb-1">Account Name</p>
                <p className="font-semibold text-sm text-foreground">{acct.accountName}</p>
              </div>
            </div>
            <div className="bg-muted/40 border-t border-border/30 px-5 py-3">
              <p className="text-xs text-muted-foreground leading-relaxed">
                Transfer from any bank app or USSD · Wallet credited within 1–5 minutes · Account number is permanent
              </p>
            </div>
          </div>
        ))}

        {/* Fund via ATM Card */}
        <button
          onClick={openCardModal}
          className="w-full flex items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed border-primary/30 bg-primary/5 hover:bg-primary/10 hover:border-primary/50 transition-all py-4 text-sm font-semibold text-primary active:scale-[0.98]"
          data-testid="button-fund-atm-card"
        >
          <CreditCard className="w-4 h-4" />
          Fund via ATM / Debit Card
        </button>

      </div>

      {/* ── Card Funding Modal ──────────────────────────────────────────────── */}
      <Dialog open={showCardModal} onOpenChange={(o) => { if (!o) closeCardModal(); }}>
        <DialogContent className="max-w-sm mx-auto rounded-3xl border-0 shadow-2xl p-0 overflow-hidden" data-testid="card-funding-modal">
          {/* Premium colored header */}
          <div className="bg-primary-fill px-6 pt-8 pb-10 text-primary-foreground text-center">
            <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mx-auto mb-4">
              <CreditCard className="w-9 h-9" />
            </div>
            <DialogHeader>
              <DialogTitle className="text-primary-foreground text-xl font-bold text-center">
                Fund via Card
              </DialogTitle>
            </DialogHeader>
            <p className="text-primary-foreground/80 text-sm mt-1">Add money using your debit card</p>
          </div>

          <div className="px-6 py-6 -mt-4 bg-card rounded-t-3xl">

          {/* Step: Enter Amount */}
          {(cardStep === "enter" || initMutation.isPending) && (
            <div className="space-y-5 pt-1">
              <div className="space-y-2">
                <Label>Amount (₦)</Label>
                {/* The shared amount field — see components/CurrencyInput.tsx. */}
                <CurrencyInput
                  placeholder="e.g. 5,000"
                  value={cardAmount}
                  onChangeValue={(v) => { setCardAmount(v); setCardError(""); }}
                  data-testid="input-card-amount"
                  disabled={initMutation.isPending}
                />
                {cardError && (
                  <p className="text-xs text-destructive flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" />{cardError}
                  </p>
                )}
              </div>

              {/* Quick amounts */}
              <div className="grid grid-cols-3 gap-2">
                {QUICK_AMOUNTS.map(q => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => { setCardAmount(String(q)); setCardError(""); }}
                    className={`py-2 rounded-xl text-sm font-semibold border transition-all ${cardAmount === String(q) ? "bg-primary-fill text-primary-foreground border-primary" : "bg-muted/40 border-border/50 hover:border-primary/40 text-foreground"}`}
                    data-testid={`quick-amount-${q}`}
                  >
                    ₦{q.toLocaleString()}
                  </button>
                ))}
              </div>

              {cardFee ? (
                <div className="rounded-xl border border-border/60 p-3 text-sm space-y-1.5" data-testid="card-fee-breakdown">
                  <div className="flex justify-between"><span className="text-muted-foreground">Card processing fee</span><span className="font-medium">{naira(cardFee.fee)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Your card is charged</span><span className="font-medium">{naira(cardFee.total)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Your wallet receives</span><span className="font-semibold">{naira(cardFee.amount)}</span></div>
                </div>
              ) : (
                <div className="rounded-xl bg-warning-surface border border-warning/30 px-4 py-3 text-xs text-warning space-y-1">
                  <p className="font-semibold">How it works</p>
                  <p>
                    {cardFeeError
                      ? "Pay securely with your debit or ATM card. A card processing fee is added at payment; bank transfer is free."
                      : "Enter an amount, then pay securely with your debit or ATM card. A small processing fee is added on top, and your wallet receives the full amount."}
                  </p>
                </div>
              )}

              <Button
                className="w-full rounded-xl"
                onClick={handleInitialize}
                disabled={initMutation.isPending || !cardAmount}
                data-testid="button-proceed-card-payment"
              >
                {initMutation.isPending
                  ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Setting up payment...</>
                  : <><ArrowRight className="w-4 h-4 mr-2" /> {cardFee ? `Pay ${naira(cardFee.total)}` : "Proceed to Payment"}</>}
              </Button>
            </div>
          )}

          {/* Step: Confirm (test mode or after Flutterwave redirect) */}
          {cardStep === "confirm" && pendingRef && (
            <div className="space-y-5 pt-1">
              {pendingRef.testMode ? (
                <div className="rounded-2xl border border-border/60 bg-muted/30 p-5 space-y-3 text-center">
                  <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center mx-auto">
                    <CreditCard className="w-6 h-6 text-primary" />
                  </div>
                  <div>
                    <p className="font-bold text-base">Simulated Payment</p>
                    <p className="text-sm text-muted-foreground mt-1">
                      ₦{pendingRef.amount.toLocaleString()} will be credited to your wallet
                    </p>
                  </div>
                  <div className="rounded-xl bg-info-surface border border-info/30 px-4 py-3 text-xs text-info">
                    <p className="font-semibold">Test Mode Active</p>
                    <p>Card payments are not yet configured. This is a simulated payment — no real card is charged.</p>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-border/60 bg-muted/30 p-5 space-y-3 text-center">
                  <div className="w-12 h-12 rounded-full bg-success-surface flex items-center justify-center mx-auto">
                    <CheckCircle2 className="w-6 h-6 text-success" />
                  </div>
                  <div>
                    <p className="font-bold text-base">Payment Page Opened</p>
                    <p className="text-sm text-muted-foreground mt-1">
                      Complete your ₦{pendingRef.amount.toLocaleString()} payment in the payment window, then click below.
                    </p>
                  </div>
                </div>
              )}

              {cardError && (
                <p className="text-xs text-destructive flex items-center gap-1">
                  <AlertCircle className="w-3 h-3" />{cardError}
                </p>
              )}

              <div className="flex gap-3">
                <Button
                  variant="outline"
                  className="flex-1 rounded-xl"
                  onClick={() => { setCardStep("enter"); setCardError(""); setPendingRef(null); }}
                  data-testid="button-card-cancel"
                >
                  <X className="w-4 h-4 mr-1" /> Cancel
                </Button>
                <Button
                  className="flex-1 rounded-xl"
                  onClick={handleVerify}
                  data-testid="button-card-confirm"
                >
                  {pendingRef.testMode ? "Confirm & Credit" : "I've Paid — Credit Wallet"}
                </Button>
              </div>
            </div>
          )}

          {/* Step: Processing */}
          {cardStep === "processing" && (
            <div className="flex flex-col items-center gap-4 py-8">
              <Loader2 className="w-10 h-10 animate-spin text-primary" />
              <div className="text-center">
                <p className="font-semibold">Processing payment...</p>
                <p className="text-sm text-muted-foreground mt-1">Verifying and crediting your wallet</p>
              </div>
            </div>
          )}

          {/* Step: Success */}
          {cardStep === "success" && cardResult && (
            <div className="space-y-5 pt-1">
              <div className="rounded-2xl border border-success/30 bg-success-surface p-6 text-center space-y-3">
                <div className="w-14 h-14 rounded-full bg-success-surface flex items-center justify-center mx-auto">
                  <CheckCircle2 className="w-7 h-7 text-success" />
                </div>
                <div>
                  <p className="font-bold text-lg text-success">
                    ₦{Number(cardResult.amount).toLocaleString()} Credited!
                  </p>
                  <p className="text-sm text-success mt-1">
                    Your wallet has been funded successfully.
                  </p>
                </div>
                <div className="text-xs text-success bg-success-surface rounded-xl px-4 py-2">
                  New Balance: <span className="font-bold">₦{Number(cardResult.newBalance).toLocaleString()}</span>
                </div>
              </div>
              <Button className="w-full rounded-xl" onClick={() => setShowCardModal(false)} data-testid="button-card-done">
                Done
              </Button>
            </div>
          )}

          </div>
        </DialogContent>
      </Dialog>
    </Layout>
  );
}
