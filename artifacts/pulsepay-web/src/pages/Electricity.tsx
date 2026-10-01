import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { useUtilityFee } from "@/hooks/use-utility-fee";
import { checkAffordability, utilityTotal } from "@workspace/money-rules";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomerVerifyField, verifyBlocksPayment, type VerifyStateKind } from "@/components/CustomerVerifyField";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { PinVerifyModal } from "@/components/PinVerifyModal";
import { PinSetupModal } from "@/components/PinSetupModal";
import { useAuth } from "@/hooks/use-auth";
import { UnifiedReceipt, type UnifiedReceiptProps } from "@/components/UnifiedReceipt";
import { useLocation } from "wouter";
import { Loader2, Zap, ChevronLeft, ArrowRight } from "lucide-react";
import { toUserMessage } from "@/lib/errors";
import { DISCOS as SHARED_DISCOS } from "@workspace/nigeria";

const DISCOS = SHARED_DISCOS.map((d) => ({
  id: d.id,
  label: d.label,
  subtitle: d.hint,
}));

const QUICK_AMOUNTS = [1000, 2000, 3000, 5000, 10000, 20000];

type ElectricityStep = "provider" | "meter" | "amount" | "review" | "pin" | "processing" | "result";

export default function Electricity() {
  const { data: wallet } = useWallet();
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [showPinSetup, setShowPinSetup] = useState(false);

  const [step, setStep] = useState<ElectricityStep>("provider");

  const [selectedDisco, setSelectedDisco] = useState("");
  const [meterNumber, setMeterNumber] = useState("");
  const [meterType, setMeterType] = useState<"prepaid" | "postpaid">("prepaid");
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<VerifyStateKind>("idle");
  const [rawAmount, setRawAmount] = useState("");

  const [receiptData, setReceiptData] = useState<UnifiedReceiptProps | null>(null);

  const [validationError, setValidationError] = useState("");

  const balance = parseFloat(wallet?.balance ?? "0");
  const numericAmount = parseFloat(rawAmount.replace(/,/g, "")) || 0;
  const utilityFee = useUtilityFee("electricity", selectedDisco || null);
  const payable = numericAmount > 0 ? utilityTotal(numericAmount, utilityFee.fee) : null;
  const affordability = checkAffordability(payable, wallet?.balance);
  const insufficient = numericAmount > 0 && !affordability.affordable;

  const mutation = useMutation({
    mutationFn: async (auth: { pin?: string; webauthnAuthorization?: string } = {}) => {
      const res = await apiRequest("POST", "/api/electricity/pay", {
        disco: selectedDisco,
        meterNumber,
        type: meterType,
        amount: String(numericAmount),
        ...(auth.pin ? { pin: auth.pin } : {}),
        ...(auth.webauthnAuthorization ? { webauthnAuthorization: auth.webauthnAuthorization } : {}),
      });
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });

      const isDelivered = data?.providerStatus === "delivered";
      setReceiptData({
        status: isDelivered ? "success" : "pending",
        type: "electricity",
        amount: numericAmount,
        reference: data?.reference ?? `PP-ELEC-${Date.now()}`,
        timestamp: new Date().toISOString(),
        disco: selectedDisco,
        meterNumber: meterNumber,
        electricityToken: data?.token || undefined,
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
      const pinCode = e instanceof ApiError ? e.code : undefined;
      if (pinCode === "WRONG_PIN" || pinCode === "PIN_REQUIRED") {
        setPinError(toUserMessage(e, "bill"));
        const left = (e as any)?.body?.attemptsLeft ?? (e as any)?.data?.attemptsLeft;
        setPinAttemptsLeft(typeof left === "number" ? left : null);
        setStep("pin");
        return;
      }
      if (pinCode === "PIN_SETUP_REQUIRED") {
        setStep("review");
        setShowPinSetup(true);
        return;
      }
      if (pinCode === "ACCOUNT_LOCKED") {
        setStep("review");
        toast({ title: "Account locked", description: toUserMessage(e, "bill"), variant: "destructive" });
        return;
      }
      setReceiptData({
        status: "failed",
        type: "electricity",
        amount: numericAmount,
        reference: `PP-ELEC-${Date.now()}`,
        timestamp: new Date().toISOString(),
        disco: selectedDisco,
        meterNumber: meterNumber,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        onSendAgain: () => { setStep("review"); setReceiptData(null); },
      });
      setStep("result");
      toast({ title: "Failed", description: toUserMessage(e, "bill"), variant: "destructive" });
    },
  });

  function resetForm() {
    setStep("provider");
    setSelectedDisco("");
    setMeterNumber("");
    setMeterType("prepaid");
    setRawAmount("");
    setReceiptData(null);
  }

  function goBack() {
    const stepOrder: ElectricityStep[] = ["provider", "meter", "amount", "review"];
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

  function submitPayment(pin?: string, webauthnAuthorization?: string) {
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
            <div className="w-20 h-20 rounded-full bg-warning/10 flex items-center justify-center">
              <Loader2 className="w-10 h-10 text-warning animate-spin" />
            </div>
            <div className="absolute inset-0 rounded-full border-2 border-warning/30 animate-ping" style={{ animationDuration: "1.5s" }} />
          </div>
          <div className="text-center space-y-2">
            <p className="text-lg font-bold text-foreground">Processing Payment</p>
            <p className="text-sm text-muted-foreground">Please wait while we process your electricity payment...</p>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10">

        {}
        {step !== "provider" && (
          <button
            onClick={goBack}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            Back
          </button>
        )}

        {}
        <div className="flex items-center justify-between bg-warning-surface border border-warning/20 rounded-2xl px-4 py-3 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Available Balance</p>
            <p className="text-lg font-bold text-foreground">₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-warning-surface flex items-center justify-center">
            <Zap className="w-5 h-5 text-warning" />
          </div>
        </div>

        {}
        {step === "provider" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Electricity Bill</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Select your electricity provider</p>
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              {DISCOS.map(d => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => { setSelectedDisco(d.id); setStep("meter"); }}
                  className="flex flex-col items-center gap-1.5 p-3.5 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-95 text-center"
                >
                  <Zap className="w-5 h-5 text-warning" />
                  <span className="text-xs font-bold text-foreground">{d.label}</span>
                  <span className="text-micro text-muted-foreground">{d.subtitle}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {}
        {step === "meter" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Meter Details</h2>
              <p className="text-sm text-muted-foreground mt-0.5">{selectedDisco}</p>
            </div>

            {}
            <div>
              <label className="text-sm font-semibold text-foreground mb-1.5 block">Meter Type</label>
              <div className="grid grid-cols-2 gap-2.5">
                {(["prepaid", "postpaid"] as const).map(t => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setMeterType(t)}
                    className={`py-3 rounded-xl text-sm font-semibold border-2 capitalize transition-all ${
                      meterType === t ? "border-primary bg-primary/5 text-primary" : "border-border/50 bg-card text-foreground"
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>

            {}
            <CustomerVerifyField
              label="Meter Number"
              placeholder="e.g. 4502234512"
              value={meterNumber}
              onChange={setMeterNumber}
              kind="electricity"
              productKey={selectedDisco || null}
              itemId={meterType}
              onVerified={setVerifiedName}
              onStateChange={setVerifyState}
            />

            <Button
              className="w-full h-12 rounded-xl font-bold"
              disabled={meterNumber.length < 10 || verifyBlocksPayment(verifyState)}
              onClick={() => {
                if (meterNumber.length < 10) {
                  setValidationError("Meter number must be at least 10 digits");
                  return;
                }
                setValidationError("");
                setStep("amount");
              }}
            >
              Continue <ArrowRight className="w-4 h-4 ml-2" />
            </Button>
            {validationError && step === "meter" && <p className="text-xs text-destructive font-medium mt-2">{validationError}</p>}
          </div>
        )}

        {}
        {step === "amount" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Enter Amount</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Minimum ₦500</p>
            </div>

            <div>
              <div className="relative">
                <span className="absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground font-bold text-lg">₦</span>
                <Input
                  value={rawAmount}
                  onChange={e => handleAmountInput(e.target.value)}
                  inputMode="numeric"
                  placeholder="0"
                  className="h-14 text-xl font-bold pl-8 rounded-xl border-border/60"
                />
              </div>
              <div className="grid grid-cols-3 gap-2 mt-3">
                {QUICK_AMOUNTS.map(a => (
                  <button
                    key={a}
                    type="button"
                    onClick={() => handleAmountInput(String(a))}
                    className={`py-2 rounded-xl text-sm font-semibold border transition-all active:scale-95 ${
                      numericAmount === a ? "bg-primary-fill text-primary-foreground border-primary" : "border-border/50 bg-card text-foreground"
                    }`}
                  >
                    ₦{a.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>

            {}
            {numericAmount > 0 && (
              <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-sm text-muted-foreground">Amount</span>
                  <span className="text-sm font-medium text-foreground" data-testid="elec-base-amount">
                    ₦{numericAmount.toLocaleString()}
                  </span>
                </div>

                {utilityFee.unavailable ? (
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-xs font-medium text-destructive" data-testid="elec-fee-error">
                      We couldn't load the service fee, so we can't show your total yet.
                    </span>
                    <button
                      type="button"
                      onClick={() => utilityFee.refetch()}
                      className="text-xs font-bold text-primary underline shrink-0"
                      data-testid="elec-fee-retry"
                    >
                      Try again
                    </button>
                  </div>
                ) : utilityFee.loading ? (
                  <div className="flex justify-between">
                    <span className="text-sm text-muted-foreground">Service fee</span>
                    <span className="text-sm text-muted-foreground">Checking…</span>
                  </div>
                ) : (
                  <>
                    <div className="flex justify-between">
                      <span className="text-sm text-muted-foreground">Service fee</span>
                      <span className="text-sm font-medium text-foreground" data-testid="elec-service-fee">
                        {utilityFee.fee === 0 ? "Free" : `₦${(utilityFee.fee ?? 0).toLocaleString()}`}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-border/50 pt-1.5">
                      <span className="text-sm font-semibold text-foreground">Total payable</span>
                      <span className="font-bold text-primary text-lg" data-testid="elec-total">
                        ₦{(payable ?? numericAmount).toLocaleString()}
                      </span>
                    </div>
                  </>
                )}

                {insufficient && (
                  <p className="text-xs text-destructive font-medium pt-1" data-testid="elec-insufficient">
                    Insufficient balance. You need ₦
                    {affordability.shortfall.toLocaleString("en-NG", { minimumFractionDigits: 2 })} more.
                  </p>
                )}
              </div>
            )}

            <Button
              className="w-full h-12 rounded-xl font-bold"
              disabled={insufficient || utilityFee.unavailable || numericAmount < 500}
              onClick={() => {
                if (numericAmount < 500) {
                  setValidationError("Minimum amount is ₦500 for electricity");
                  return;
                }
                setValidationError("");
                setStep("review");
              }}
            >
              Continue to Review <ArrowRight className="w-4 h-4 ml-2" />
            </Button>
            {validationError && step === "amount" && <p className="text-xs text-destructive font-medium mt-2">{validationError}</p>}
          </div>
        )}

        {}
        {step === "review" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Review Payment</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Confirm your electricity payment</p>
            </div>

            <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
              <div className="px-5 py-3 border-b border-border/40 flex items-center gap-2">
                <Zap className="w-4 h-4 text-warning" />
                <span className="text-sm font-bold text-foreground">Electricity Payment</span>
              </div>

              <div className="px-5 py-4 space-y-3.5">
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Provider</span>
                  <span className="text-sm font-semibold text-right text-foreground">{selectedDisco}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Meter Number</span>
                  <span className="text-sm font-semibold text-right text-foreground">{meterNumber}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Meter Type</span>
                  <span className="text-sm font-semibold text-right text-foreground capitalize">{meterType}</span>
                </div>
                <div className="border-t border-border/40 pt-3 flex items-start justify-between gap-4">
                  <span className="text-xs font-bold text-foreground shrink-0">Amount</span>
                  <span className="text-base font-black text-primary">₦{numericAmount.toLocaleString()}</span>
                </div>
              </div>
            </div>

            <Button
              className="w-full h-14 rounded-2xl text-base font-bold"
              onClick={handleSubmit}
              disabled={mutation.isPending}
            >
              {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2" />Processing...</> : `Pay $₦${numericAmount.toLocaleString()}`}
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
          onVerified={(pin) => submitPayment(pin)}
          webauthnScope="transfer"
          onWebauthnAuthorized={(nonce) => submitPayment(undefined, nonce)}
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
