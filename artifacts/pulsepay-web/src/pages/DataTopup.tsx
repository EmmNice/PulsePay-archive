import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { UnifiedReceipt, type UnifiedReceiptProps } from "@/components/UnifiedReceipt";
import { useLocation } from "wouter";
import { Loader2, ChevronLeft, ArrowRight } from "lucide-react";
import { toUserMessage } from "@/lib/errors";
import { NetworkLogo } from "@/components/brand/NetworkLogo";

const NETWORKS = [
  { id: "MTN", label: "MTN", color: "#FFC003", bg: "#FFF8DC" },
  { id: "Glo", label: "Glo", color: "#008751", bg: "#E8F5E9" },
  { id: "Airtel", label: "Airtel", color: "#E40000", bg: "#FFEBEE" },
  /* `id` is the backend enum value and must stay "9mobile"; the label is what
     the customer reads, and 9mobile has rebranded to T2. */
  { id: "9mobile", label: "T2", color: "#FF6B00", bg: "#FFF0E6" },
];

function detectNetwork(phone: string): string | null {
  const clean = phone.replace(/\D/g, "");
  const p = clean.startsWith("0") ? clean.slice(0, 4) : "0" + clean.slice(0, 3);
  const MTN = ["0803", "0806", "0813", "0816", "0703", "0706", "0903", "0906", "0913", "0916"];
  const GLO = ["0805", "0807", "0815", "0905", "0915", "0705"];
  const AIRTEL = ["0802", "0808", "0812", "0902", "0907", "0912", "0708"];
  const T2 = ["0809", "0817", "0818", "0908", "0909"];
  if (MTN.includes(p)) return "MTN";
  if (GLO.includes(p)) return "Glo";
  if (AIRTEL.includes(p)) return "Airtel";
  if (T2.includes(p)) return "9mobile";
  return null;
}

/**
 * The catalogue comes from the provider, per phone number.
 *
 * A hardcoded DATA_PLANS constant used to live here: five MTN bundles at prices
 * that were stale, with locally-invented ids ("mtn-3") that meant nothing to 9PSB
 * and so could never have completed a purchase. The mobile app carried a different
 * hardcoded list again, with different ids and different prices.
 *
 * 9PSB keys its catalogue on the MSISDN because it derives the network from it, so
 * the plans shown are the plans this number can genuinely buy — and the price the
 * customer is charged is re-derived server-side from the same catalogue.
 */
interface LivePlan {
  planId: string;
  size: string;
  validity: string;
  price: number;
  cadence: "daily" | "weekly" | "monthly" | "extended";
  label: string;
}

interface PlanCatalogue {
  available: boolean;
  reason?: string;
  network: string | null;
  plans: LivePlan[];
}

/** Order and labels for the daily / weekly / monthly grouping. */
const CADENCE_SECTIONS: { key: LivePlan["cadence"]; label: string; hint: string }[] = [
  { key: "daily", label: "Daily", hint: "Up to 3 days" },
  { key: "weekly", label: "Weekly", hint: "Up to 10 days" },
  { key: "monthly", label: "Monthly", hint: "About a month" },
  { key: "extended", label: "Extended", hint: "Longer plans" },
];

type DataStep = "network" | "details" | "review" | "processing" | "result";

export default function DataTopup() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  // Step state
  const [step, setStep] = useState<DataStep>("network");

  // Form state
  const [selectedNetwork, setSelectedNetwork] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [selectedPlan, setSelectedPlan] = useState("");

  // Result
  const [receiptData, setReceiptData] = useState<UnifiedReceiptProps | null>(null);

  // Validation
  const [validationError, setValidationError] = useState("");

  const balance = parseFloat(wallet?.balance ?? "0");

  /*
   * Only ask once the number is plausibly complete. Nigerian MSISDNs are 11
   * digits; querying on every keystroke would hammer the provider and show a
   * catalogue for the wrong network halfway through typing.
   */
  const digits = phoneNumber.replace(/\D/g, "");
  const phoneReady = digits.length >= 11;

  const { data: catalogue, isLoading: plansLoading } = useQuery<PlanCatalogue>({
    queryKey: [`/api/data/plans?phone=${digits}`],
    enabled: phoneReady,
    staleTime: 15 * 60 * 1000,
  });

  const plans = catalogue?.available ? catalogue.plans : [];
  const chosenPlan = plans.find((p: LivePlan) => p.planId === selectedPlan);
  const insufficient = chosenPlan ? chosenPlan.price > balance : false;

  const sections = CADENCE_SECTIONS
    .map(section => ({ ...section, items: plans.filter((p: LivePlan) => p.cadence === section.key) }))
    .filter(section => section.items.length > 0);

  const mutation = useMutation({
    mutationFn: async () => {
      // No `amount`: the server reads the price from the provider's catalogue for
      // this number. Sending it was the pricing hole, and the field being required
      // while this caller omitted it is what broke every web data purchase.
      const res = await apiRequest("POST", "/api/data/topup", {
        network: selectedNetwork,
        phoneNumber,
        planId: selectedPlan,
      });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      setReceiptData({
        status: "success",
        type: "data",
        amount: chosenPlan?.price ?? 0,
        reference: `PP-DATA-${Date.now()}`,
        timestamp: new Date().toISOString(),
        network: selectedNetwork,
        phoneNumber: phoneNumber,
        dataPlan: chosenPlan ? `${chosenPlan.size} · ${chosenPlan.validity}` : undefined,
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
      setReceiptData({
        status: "failed",
        type: "data",
        amount: chosenPlan?.price ?? 0,
        reference: `PP-DATA-${Date.now()}`,
        timestamp: new Date().toISOString(),
        network: selectedNetwork,
        phoneNumber: phoneNumber,
        dataPlan: chosenPlan ? `${chosenPlan.size} · ${chosenPlan.validity}` : undefined,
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
    setSelectedPlan("");
    setReceiptData(null);
  }

  function goBack() {
    const stepOrder: DataStep[] = ["network", "details", "review"];
    const idx = stepOrder.indexOf(step);
    if (idx > 0) setStep(stepOrder[idx - 1]);
  }

  function handleSubmit() {
    setStep("processing");
    mutation.mutate();
  }

  // RESULT STEP
  if (step === "result" && receiptData) {
    return (
      <Layout>
        <UnifiedReceipt {...receiptData} />
      </Layout>
    );
  }

  // PROCESSING STEP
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
            <p className="text-lg font-bold text-foreground">Purchasing Data</p>
            <p className="text-sm text-muted-foreground">Please wait...</p>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10">

        {/* Back button */}
        {step !== "network" && (
          <button
            onClick={goBack}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            Back
          </button>
        )}

        {/* Balance pill */}
        <div className="flex items-center justify-between bg-primary/8 border border-primary/20 rounded-2xl px-4 py-3 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Available Balance</p>
            <p className="text-lg font-bold text-foreground">₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12.55a11 11 0 0 1 14.08 0" /><path d="M1.42 9a16 16 0 0 1 21.16 0" /><path d="M8.53 16.11a6 6 0 0 1 6.95 0" /><line x1="12" y1="20" x2="12.01" y2="20" />
            </svg>
          </div>
        </div>

        {/* STEP: NETWORK */}
        {step === "network" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Buy Data</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Select your network provider</p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              {NETWORKS.map(n => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => { setSelectedNetwork(n.id); setSelectedPlan(""); setStep("details"); }}
                  className="flex flex-col items-center gap-2 p-5 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-95"
                >
                  {/* The carrier's own mark, not its initial. See NetworkLogo.tsx. */}
                  <NetworkLogo network={n.id} className="w-12 h-12 rounded-full" />
                  <span className="text-sm font-bold text-foreground">{n.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* STEP: DETAILS */}
        {step === "details" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">{selectedNetwork} Data</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Enter phone number and select a plan</p>
            </div>

            {/* Network badge */}
            <div className="flex items-center gap-2">
              {NETWORKS.filter(n => n.id === selectedNetwork).map(n => (
                <span key={n.id} className="inline-flex items-center gap-1.5 pl-1 pr-3 py-1 rounded-full text-xs font-bold" style={{ backgroundColor: n.bg, color: n.color }}>
                  <NetworkLogo network={n.id} className="w-5 h-5 rounded-full" />
                  {n.label}
                </span>
              ))}
            </div>

            {/* Phone number */}
            <div>
              <label className="text-sm font-semibold text-foreground mb-1.5 block">Phone Number</label>
              <Input
                value={phoneNumber}
                onChange={(e) => {
                  setPhoneNumber(e.target.value);
                  const detected = detectNetwork(e.target.value);
                  if (detected) {
                    setSelectedNetwork(detected);
                    setSelectedPlan("");
                  }
                }}
                type="tel"
                inputMode="numeric"
                placeholder="08012345678"
                className="h-13 text-base rounded-xl border-border/60"
              />
            </div>

            {/*
              * Plans, grouped by how long they last.
              *
              * A flat grid of every bundle a network sells is unusable — MTN alone
              * returns dozens. Daily / Weekly / Monthly is how a customer actually
              * decides, and the grouping is derived from the provider's own validity
              * string rather than invented here.
              */}
            <div>
              <div className="flex items-baseline justify-between mb-3">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">
                  Choose Plan
                </p>
                {catalogue?.network && (
                  <span className="text-micro text-muted-foreground">
                    {catalogue.network} · live prices
                  </span>
                )}
              </div>

              {!phoneReady && (
                <div className="rounded-2xl border border-dashed border-border/70 bg-muted/20 p-5 text-center">
                  <p className="text-sm text-muted-foreground">
                    Enter the full phone number to see the plans available on that line.
                  </p>
                </div>
              )}

              {phoneReady && plansLoading && (
                <div className="grid grid-cols-2 gap-2.5">
                  {/* Skeletons sized like the real tiles, so the grid does not jump. */}
                  {[0, 1, 2, 3].map(i => (
                    <div key={i} className="p-3.5 rounded-2xl border-2 border-border/40 bg-card">
                      <div className="h-5 w-16 rounded bg-muted animate-pulse" />
                      <div className="h-3 w-12 rounded bg-muted animate-pulse mt-2" />
                      <div className="h-4 w-14 rounded bg-muted animate-pulse mt-3" />
                    </div>
                  ))}
                </div>
              )}

              {/*
                * Honest unavailability.
                *
                * When the provider catalogue cannot be reached, this says so instead
                * of falling back to a stale hardcoded list. Showing prices we cannot
                * honour is how a customer gets debited for a bundle that never
                * arrives.
                */}
              {phoneReady && !plansLoading && !catalogue?.available && (
                <div className="rounded-2xl border border-warning/40 bg-warning/5 p-4">
                  <p className="text-sm font-semibold text-foreground">Data plans unavailable</p>
                  <p className="text-sm text-muted-foreground mt-1">
                    {catalogue?.reason ?? "We could not load data bundles just now. Please try again shortly."}
                  </p>
                </div>
              )}

              {phoneReady && !plansLoading && catalogue?.available && (
                <div className="space-y-4">
                  {sections.map(section => (
                    <div key={section.key}>
                      <div className="flex items-baseline gap-2 mb-2">
                        <p className="text-sm font-bold text-foreground">{section.label}</p>
                        <span className="text-micro text-muted-foreground">{section.hint}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-2.5">
                        {section.items.map((plan: LivePlan) => (
                          <button
                            key={plan.planId}
                            type="button"
                            onClick={() => setSelectedPlan(plan.planId)}
                            className={`min-h-[44px] p-3.5 rounded-2xl border-2 text-left transition-all active:scale-95 ${
                              selectedPlan === plan.planId
                                ? "border-primary bg-primary/5 shadow-md"
                                : "border-border/50 bg-card hover:border-primary/30"
                            }`}
                          >
                            <p className="text-base font-black text-foreground">{plan.size}</p>
                            <p className="text-micro text-muted-foreground mt-0.5">{plan.validity}</p>
                            <p
                              className={`text-sm font-bold mt-2 ${
                                selectedPlan === plan.planId ? "text-primary" : "text-foreground"
                              }`}
                            >
                              ₦{plan.price.toLocaleString()}
                            </p>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Summary */}
            {chosenPlan && (
              <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{chosenPlan.size} - {chosenPlan.validity}</span>
                  <span className="font-bold text-primary">₦{chosenPlan.price.toLocaleString()}</span>
                </div>
                {insufficient && <p className="text-xs text-destructive font-medium">Insufficient balance</p>}
              </div>
            )}

            <Button
              className="w-full h-12 rounded-xl font-bold"
              disabled={insufficient || !selectedPlan || phoneNumber.length < 10}
              onClick={() => {
                if (phoneNumber.replace(/\D/g, "").length < 11) {
                  setValidationError("Phone number must be at least 11 digits");
                  return;
                }
                if (!selectedPlan) {
                  setValidationError("Please select a data plan");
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

        {/* STEP: REVIEW */}
        {step === "review" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Review Purchase</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Confirm your data purchase</p>
            </div>

            <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
              <div className="px-5 py-3 border-b border-border/40 flex items-center gap-2">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 12.55a11 11 0 0 1 14.08 0" /><path d="M1.42 9a16 16 0 0 1 21.16 0" /><path d="M8.53 16.11a6 6 0 0 1 6.95 0" /><line x1="12" y1="20" x2="12.01" y2="20" />
                </svg>
                <span className="text-sm font-bold text-foreground">Data Purchase</span>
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
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Data Plan</span>
                  <span className="text-sm font-semibold text-right text-foreground">{chosenPlan?.size} - {chosenPlan?.validity}</span>
                </div>
                <div className="border-t border-border/40 pt-3 flex items-start justify-between gap-4">
                  <span className="text-xs font-bold text-foreground shrink-0">Amount</span>
                  <span className="text-base font-black text-primary">₦{chosenPlan?.price.toLocaleString()}</span>
                </div>
              </div>
            </div>

            <Button
              className="w-full h-14 rounded-2xl text-base font-bold"
              onClick={handleSubmit}
              disabled={mutation.isPending}
            >
              {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2" />Processing...</> : `Buy Data`}
            </Button>
          </div>
        )}
      </div>

      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
