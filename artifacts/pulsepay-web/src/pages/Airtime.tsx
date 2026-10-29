import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { PinVerifyModal } from "@/components/PinVerifyModal";
import { PinSetupModal } from "@/components/PinSetupModal";
import { useAuth } from "@/hooks/use-auth";
import { UnifiedReceipt, type UnifiedReceiptProps } from "@/components/UnifiedReceipt";
import { useLocation } from "wouter";
import { Loader2, ChevronLeft, ArrowRight } from "lucide-react";
import { toUserMessage } from "@/lib/errors";
import { NetworkLogo } from "@/components/brand/NetworkLogo";
import { detectNetwork } from "@workspace/nigeria";

const NETWORKS = [
  { id: "MTN", label: "MTN", color: "#FFC003", bg: "#FFF8DC" },
  { id: "Glo", label: "Glo", color: "#008751", bg: "#E8F5E9" },
  { id: "Airtel", label: "Airtel", color: "#E40000", bg: "#FFEBEE" },
  { id: "9mobile", label: "T2", color: "#FF6B00", bg: "#FFF0E6" },
];

const QUICK_AMOUNTS = [100, 200, 500, 1000, 2000, 5000];

type CashbackQuote = {
  price: number;
  percent: number;
  cashback: number;
  balance: number;
  paidWithCashback: number;
  paidFromWallet: number;
};

type AirtimeStep = "network" | "details" | "review" | "pin" | "processing" | "result";

export default function Airtime() {
  const { data: wallet } = useWallet();
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  const [step, setStep] = useState<AirtimeStep>("network");

  const [selectedNetwork, setSelectedNetwork] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [rawAmount, setRawAmount] = useState("");

  const [receiptData, setReceiptData] = useState<UnifiedReceiptProps | null>(null);

  const [validationError, setValidationError] = useState("");

  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [showPinSetup, setShowPinSetup] = useState(false);

  const balance = parseFloat(wallet?.balance ?? "0");
  const numericAmount = parseFloat(rawAmount.replace(/,/g, "")) || 0;
  const [useCashback, setUseCashback] = useState(false);
  // The server works out the cashback; the customer always pays the full airtime value.
  const quoteUrl = selectedNetwork && numericAmount > 0
    ? `/api/cashback/quote?kind=airtime&network=${encodeURIComponent(selectedNetwork)}&amount=${numericAmount}&useCashback=${useCashback}`
    : null;
  const { data: cashbackQuote } = useQuery<CashbackQuote>({
    queryKey: [quoteUrl ?? "/api/cashback/quote"],
    enabled: !!quoteUrl,
    placeholderData: (prev) => prev,
  });
  const cashbackBalance = cashbackQuote?.balance ?? 0;
  const cashbackPercent = quoteUrl ? cashbackQuote?.percent ?? 0 : 0;
  const cashbackReward = quoteUrl ? cashbackQuote?.cashback ?? 0 : 0;
  const paidWithCashback = quoteUrl && useCashback ? cashbackQuote?.paidWithCashback ?? 0 : 0;
  const youPay = numericAmount;
  const fromWallet = Math.max(0, Math.round((youPay - paidWithCashback) * 100) / 100);
  const insufficient = youPay > 0 && fromWallet > balance;

  const mutation = useMutation({
    mutationFn: async (auth: { pin?: string; webauthnAuthorization?: string } = {}) => {
      const res = await apiRequest("POST", "/api/airtime/topup", {
        network: selectedNetwork,
        phoneNumber,
        amount: String(numericAmount),
        ...(useCashback && paidWithCashback > 0 ? { useCashback: true } : {}),
        ...(auth.pin ? { pin: auth.pin } : {}),
        ...(auth.webauthnAuthorization ? { webauthnAuthorization: auth.webauthnAuthorization } : {}),
      });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      setReceiptData({
        status: "success",
        type: "airtime",
        amount: numericAmount,
        reference: `PP-AIR-${Date.now()}`,
        timestamp: new Date().toISOString(),
        network: selectedNetwork,
        phoneNumber: phoneNumber,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        onSendAgain: () => { resetForm(); },
      });
      setStep("result");
    },
    onError: (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") {
        setShowDuplicateModal(true);
        setStep("review");
        return;
      }
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "WRONG_PIN" || code === "PIN_REQUIRED") {
        setPinError(toUserMessage(e, "bill"));
        const left = (e as any)?.body?.attemptsLeft ?? (e as any)?.data?.attemptsLeft;
        setPinAttemptsLeft(typeof left === "number" ? left : null);
        setStep("pin");
        return;
      }
      if (code === "PIN_SETUP_REQUIRED") {
        setStep("review");
        setShowPinSetup(true);
        return;
      }
      if (code === "ACCOUNT_LOCKED") {
        setStep("review");
        toast({ title: "Account locked", description: toUserMessage(e, "bill"), variant: "destructive" });
        return;
      }
      setReceiptData({
        status: "failed",
        type: "airtime",
        amount: numericAmount,
        reference: `PP-AIR-${Date.now()}`,
        timestamp: new Date().toISOString(),
        network: selectedNetwork,
        phoneNumber: phoneNumber,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        onSendAgain: () => { setStep("review"); setReceiptData(null); },
      });
      setStep("result");
      toast({ title: "Failed", description: toUserMessage(e, "bill"), variant: "destructive" });
    },
  });

  function resetForm() {
    setStep("network");
    setSelectedNetwork("");
    setPhoneNumber("");
    setRawAmount("");
    setUseCashback(false);
    setReceiptData(null);
  }

  function goBack() {
    const stepOrder: AirtimeStep[] = ["network", "details", "review"];
    const idx = stepOrder.indexOf(step);
    if (idx > 0) setStep(stepOrder[idx - 1]);
  }

  function handleAmountInput(val: string) {
    const clean = val.replace(/[^0-9]/g, "");
    setRawAmount(clean ? Number(clean).toLocaleString() : "");
  }

  function handleSubmit() {
    setPinError(null);
    setPinAttemptsLeft(null);
    if (user && !(user as any).pinReady) {
      setShowPinSetup(true);
      return;
    }
    setStep("pin");
  }

  function submitPurchase(pin?: string, webauthnAuthorization?: string) {
    setPinError(null);
    setStep("processing");
    mutation.mutate({ pin, webauthnAuthorization });
  }

  if (step === "result" && receiptData) {
    return (
      <Layout>
        <UnifiedReceipt {...receiptData} />
      </Layout>
    );
  }

  if (step === "processing") {
    return (
      <Layout>
        <div className="max-w-md mx-auto flex flex-col items-center justify-center min-h-[60vh] gap-6">
          <div className="relative">
            <div className="w-20 h-20 rounded-full bg-primary/10 flex items-center justify-center">
              <Loader2 className="w-10 h-10 text-primary animate-spin" />
            </div>
            <div className="absolute inset-0 rounded-full border-2 border-primary/30 animate-ping" style={{ animationDuration: "1.5s" }} />
          </div>
          <div className="text-center space-y-2">
            <p className="text-lg font-bold text-foreground">Sending Airtime</p>
            <p className="text-sm text-muted-foreground">Please wait...</p>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10">

        {}
        {step !== "network" && (
          <button
            onClick={goBack}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            Back
          </button>
        )}

        {}
        <div className="flex items-center justify-between bg-primary/8 border border-primary/20 rounded-2xl px-4 py-3 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Available Balance</p>
            <p className="text-lg font-bold text-foreground">₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="5" y="2" width="14" height="20" rx="2" /><line x1="12" y1="18" x2="12.01" y2="18" />
            </svg>
          </div>
        </div>

        {}
        {step === "network" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Buy Airtime</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Select your network provider</p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              {NETWORKS.map(n => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => { setSelectedNetwork(n.id); setStep("details"); }}
                  className="flex flex-col items-center gap-2 p-5 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-95"
                  style={{ borderColor: selectedNetwork === n.id ? n.color : undefined }}
                >
                  {}
                  <NetworkLogo network={n.id} className="w-12 h-12 rounded-full" />
                  <span className="text-sm font-bold text-foreground">{n.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {}
        {step === "details" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">{selectedNetwork} Airtime</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Enter phone number and amount</p>
            </div>

            {}
            <div className="flex items-center gap-2">
              {NETWORKS.filter(n => n.id === selectedNetwork).map(n => (
                <span key={n.id} className="inline-flex items-center gap-1.5 pl-1 pr-3 py-1 rounded-full text-xs font-bold" style={{ backgroundColor: n.bg, color: n.color }}>
                  <NetworkLogo network={n.id} className="w-5 h-5 rounded-full" />
                  {n.label}
                </span>
              ))}
            </div>

            {}
            <div>
              <label className="text-sm font-semibold text-foreground mb-1.5 block">Phone Number</label>
              <Input
                value={phoneNumber}
                onChange={(e) => {
                  setPhoneNumber(e.target.value);
                  const detected = detectNetwork(e.target.value);
                  if (detected) setSelectedNetwork(detected);
                }}
                type="tel"
                inputMode="numeric"
                placeholder="08012345678"
                className="h-13 text-base rounded-xl border-border/60 focus:border-primary"
              />
            </div>

            {}
            <div>
              <label className="text-sm font-semibold text-foreground mb-1.5 block">Amount</label>
              <div className="relative">
                <span className="absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground font-bold text-lg">₦</span>
                <Input
                  value={rawAmount}
                  onChange={e => handleAmountInput(e.target.value)}
                  inputMode="numeric"
                  placeholder="0"
                  className="h-14 text-xl font-bold pl-8 rounded-xl border-border/60 focus:border-primary"
                />
              </div>
              <div className="grid grid-cols-3 gap-2 mt-3">
                {QUICK_AMOUNTS.map(a => (
                  <button
                    key={a}
                    type="button"
                    onClick={() => handleAmountInput(String(a))}
                    className={`py-2 rounded-xl text-sm font-semibold border transition-all active:scale-95 ${
                      numericAmount === a ? "bg-primary-fill text-primary-foreground border-primary" : "border-border/50 bg-card text-foreground hover:border-primary/40"
                    }`}
                  >
                    ₦{a.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>

            {}
            {numericAmount > 0 && (
              <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Airtime value</span>
                  <span className="font-semibold">₦{numericAmount.toLocaleString()}</span>
                </div>
                {paidWithCashback > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Paid with cashback</span>
                    <span className="font-semibold">₦{paidWithCashback.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
                  </div>
                )}
                <div className="border-t border-border/50 pt-2 flex justify-between">
                  <span className="font-bold text-foreground">You pay</span>
                  <span className="font-bold text-lg text-primary">₦{youPay.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
                </div>
                {cashbackReward > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Cashback ({cashbackPercent}%)</span>
                    <span className="font-semibold text-primary">+₦{cashbackReward.toLocaleString("en-NG", { minimumFractionDigits: 2 })} once delivered</span>
                  </div>
                )}
                {cashbackBalance > 0 && (
                  <label className="flex items-center justify-between gap-3 pt-1 text-sm cursor-pointer">
                    <span className="text-muted-foreground">
                      Use cashback (₦{cashbackBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })} available)
                    </span>
                    <Switch checked={useCashback} onCheckedChange={setUseCashback} aria-label="Use cashback" />
                  </label>
                )}
                {insufficient && <p className="text-xs text-destructive font-medium">Insufficient balance</p>}
              </div>
            )}

            <Button
              className="w-full h-12 rounded-xl font-bold"
              disabled={insufficient || numericAmount < 50 || phoneNumber.length < 10}
              onClick={() => {
                if (phoneNumber.replace(/\D/g, "").length < 11) {
                  setValidationError("Phone number must be at least 11 digits");
                  return;
                }
                if (numericAmount < 50) {
                  setValidationError("Minimum amount is ₦50");
                  return;
                }
                setValidationError("");
                setStep("review");
              }}
            >
              Continue to Review <ArrowRight className="w-4 h-4 ml-2" />
            </Button>
            {validationError && <p className="text-xs text-destructive font-medium mt-2">{validationError}</p>}
          </div>
        )}

        {}
        {step === "review" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Review Purchase</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Confirm your airtime purchase</p>
            </div>

            <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
              <div className="px-5 py-3 border-b border-border/40 flex items-center gap-2">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="5" y="2" width="14" height="20" rx="2" /><line x1="12" y1="18" x2="12.01" y2="18" />
                </svg>
                <span className="text-sm font-bold text-foreground">Airtime Purchase</span>
              </div>

              <div className="px-5 py-4 space-y-3.5">
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Network</span>
                  <span className="text-sm font-semibold text-right text-foreground">{selectedNetwork}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Phone Number</span>
                  <span className="text-sm font-semibold text-right text-foreground">{phoneNumber}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Airtime Value</span>
                  <span className="text-sm font-semibold text-right text-foreground">₦{numericAmount.toLocaleString()}</span>
                </div>
                {paidWithCashback > 0 && (
                  <div className="flex items-start justify-between gap-4">
                    <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Paid with cashback</span>
                    <span className="text-sm font-semibold text-right text-foreground">₦{paidWithCashback.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
                  </div>
                )}
                <div className="border-t border-border/40 pt-3 flex items-start justify-between gap-4">
                  <span className="text-xs font-bold text-foreground shrink-0">You Pay</span>
                  <span className="text-base font-black text-primary">₦{youPay.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
                </div>
                {cashbackReward > 0 && (
                  <div className="flex items-start justify-between gap-4">
                    <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Cashback ({cashbackPercent}%)</span>
                    <span className="text-sm font-semibold text-right text-primary">+₦{cashbackReward.toLocaleString("en-NG", { minimumFractionDigits: 2 })} once delivered</span>
                  </div>
                )}
              </div>
            </div>

            <Button
              className="w-full h-14 rounded-2xl text-base font-bold"
              onClick={handleSubmit}
              disabled={mutation.isPending}
            >
              {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2" />Processing...</> : `Buy Airtime`}
            </Button>
          </div>
        )}
      </div>

      {}
      {showPinSetup && (
        <PinSetupModal
          open={showPinSetup}
          hasPin={!!(user as any)?.pinReady}
          onClose={() => setShowPinSetup(false)}
          onSuccess={async () => {
            setShowPinSetup(false);
            setPinError(null);
            await new Promise((r) => setTimeout(r, 300));
            setStep("pin");
          }}
        />
      )}

      {}
      {step === "pin" && (
        <PinVerifyModal
          open={true}
          onClose={() => { setStep("review"); setPinError(null); }}
          pinError={pinError}
          attemptsLeft={pinAttemptsLeft}
          onVerified={(pin) => submitPurchase(pin)}
          webauthnScope="transfer"
          onWebauthnAuthorized={(nonce) => submitPurchase(undefined, nonce)}
          loading={mutation.isPending}
        />
      )}

      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
