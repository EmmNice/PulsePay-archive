import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { useUtilityFee, utilityTotal } from "@/hooks/use-utility-fee";
import { checkAffordability } from "@/lib/affordability";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomerVerifyField, verifyBlocksPayment, type VerifyStateKind } from "@/components/CustomerVerifyField";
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
import { Loader2, Tv, ChevronLeft, ArrowRight } from "lucide-react";
import { toUserMessage } from "@/lib/errors";

const PROVIDERS = [
  { id: "DSTV", label: "DSTV", color: "#0066CC", bg: "#E8F0FB" },
  { id: "GOTV", label: "GOtv", color: "#E8820C", bg: "#FEF3E7" },
  { id: "Startimes", label: "Startimes", color: "#9B1B1B", bg: "#FDEAEA" },
];

/*
 * The plan list is FETCHED, not declared here.
 *
 * A `CABLE_PLANS` map used to sit at this spot, and mobile had its own copy that disagreed
 * about nearly every price — DSTV Compact ₦12,500 here versus ₦9,000 there, Premium ₦29,500
 * versus ₦24,500, Startimes Classic ₦4,500 versus ₦2,250. Nothing validated either against
 * the provider, so at least one client was quoting a wrong price for every package.
 *
 * Prices now come from 9PSB via `GET /api/bills/catalogue`, and the purchase route prices the
 * debit from the same catalogue. There is deliberately no fallback list — a committed price
 * list is exactly what was wrong. See api-server/src/billerCatalogue.ts.
 */
interface CataloguePackage {
  itemId: string;
  /** Stable slug. This is what goes on the wire as `planName`. */
  planName: string;
  /** The provider's name verbatim, price included: "DStv Yanga - N6,000". */
  label: string;
  /**
   * What to SHOW: the label with its redundant trailing price removed, "DStv Yanga".
   * Computed by the server (`packageDisplayName` in billerCatalogue.ts) so this client and
   * mobile read identically. Optional — a catalogue cached before the field existed lacks it.
   */
  displayName?: string;
  amount: number;
}

/**
 * The name to put in front of a customer.
 *
 * 9PSB puts the price inside the name, so rendering `label` printed the figure twice: once in
 * "DStv Yanga - N6,000" and again in the ₦6,000 beside it. Mirrors mobile's `packageName` in
 * hooks/useBillerCatalogue.ts; both fall back through `displayName → label → planName` so an
 * older cached catalogue still reads well.
 */
function packageName(pkg: Pick<CataloguePackage, "displayName" | "label" | "planName">): string {
  return pkg.displayName?.trim() || pkg.label?.trim() || pkg.planName;
}
interface BillerCatalogue {
  billers: Array<{ id: string; name: string; packages: CataloguePackage[] }>;
  source: "provider" | "cache";
}

/*
 * `"pin"` was missing from this union, and that absence WAS the bug.
 *
 * This endpoint is guarded by `requirePinForDebit`, so it refuses any request
 * without a `pin`. The page went straight from `review` to `processing` to
 * `mutate()`, so the server answered "Your transaction PIN is required." every
 * time and the page rendered it as a FAILED RECEIPT — a receipt for a payment
 * that never left the browser. `Transfer.tsx` has always had this step.
 */
type CableStep = "provider" | "details" | "review" | "pin" | "processing" | "result";

export default function CableTV() {
  const { data: wallet } = useWallet();
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  // PIN step-up. See the note above the step union for why this was missing.
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [showPinSetup, setShowPinSetup] = useState(false);

  // Step state
  const [step, setStep] = useState<CableStep>("provider");

  // Form state
  const [selectedProvider, setSelectedProvider] = useState("");
  const [smartcardNumber, setSmartcardNumber] = useState("");
  /* The decoder's registered holder, resolved before the debit. See Electricity for why. */
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<VerifyStateKind>("idle");
  const [selectedPlanName, setSelectedPlanName] = useState("");

  // Result
  const [receiptData, setReceiptData] = useState<UnifiedReceiptProps | null>(null);

  // Validation
  const [validationError, setValidationError] = useState("");

  const balance = parseFloat(wallet?.balance ?? "0");
  const catalogueQ = useQuery<BillerCatalogue>({
    queryKey: ["/api/bills/catalogue?kind=cable"],
    // Five minutes, matching the endpoint's Cache-Control. The server holds a six-hour copy
    // behind it, so this is about not refetching between navigations.
    staleTime: 5 * 60_000,
    retry: 2,
  });
  const plans =
    catalogueQ.data?.billers.find((b: BillerCatalogue["billers"][number]) => b.id.toLowerCase() === selectedProvider.toLowerCase())
      ?.packages ?? ([] as CataloguePackage[]);
  const chosenPlan = plans.find((p: CataloguePackage) => p.planName === selectedPlanName);

  /*
   * ── The convenience fee, which this page never showed ──────────────────────
   *
   * The server adds a per-biller fee and debits `base + fee` atomically. Mobile has displayed it
   * since the per-biller work shipped; web did not — so a customer chose a ₦6,000 package, saw
   * "₦6,000", and was debited ₦6,200. The figure on the button was not the figure on the receipt,
   * and the direction favoured us, which makes it worse.
   *
   * `null` while unknown, never collapsed to 0. See hooks/use-utility-fee.ts.
   */
  const utilityFee = useUtilityFee("cable", selectedProvider);
  const payable = chosenPlan ? utilityTotal(chosenPlan.amount, utilityFee.fee) : null;

  /*
   * ── Affordability against the PAYABLE, not the package price ────────────────
   *
   * This was `chosenPlan.amount > balance`, which excluded the fee — so a ₦20,750 package with a
   * ₦200 fee passed the check on a ₦20,800 balance and was then refused by the ledger, with the
   * fee invisible anywhere on screen.
   *
   * It also read a missing balance as zero (`parseFloat(wallet?.balance ?? "0")`), which happened
   * to fail safe here but is one comparison away from refusing every purchase from a funded
   * wallet on a slow connection. `checkAffordability` makes "unknown" an explicit third state
   * that never blocks.
   */
  const affordability = checkAffordability(payable, wallet?.balance);
  const insufficient = !affordability.affordable;
  const catalogueUnavailable = !catalogueQ.isPending && (catalogueQ.isError || plans.length === 0);

  const mutation = useMutation({
    mutationFn: async (auth: { pin?: string; webauthnAuthorization?: string } = {}) => {
      const res = await apiRequest("POST", "/api/cable/pay", {
        provider: selectedProvider,
        smartcardNumber,
        planName: selectedPlanName,
        /*
         * `amount` — REQUIRED, and its absence was a hard bug.
         *
         * The shared zod schema marks it required, so this request was rejected with a 400
         * before any money moved: web cable payment could not succeed at all. The page then
         * rendered the validation error as a FAILED RECEIPT, so it looked like a declined
         * payment rather than a malformed request.
         *
         * Sent as the BASE package price. The server adds the convenience fee itself and
         * re-prices the package from the provider catalogue, so this figure is a cross-check
         * rather than the source of truth — a mismatch is recorded and the catalogue price is
         * charged. See resolveCataloguePrice in api-server/src/billerCatalogue.ts.
         */
        amount: String(chosenPlan?.amount ?? 0),
        // Sent WITH the debit, never verified separately: one attempt spent per
        // real attempt.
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
        type: "cable",
        amount: chosenPlan?.amount ?? 0,
        reference: `PP-CABLE-${Date.now()}`,
        timestamp: new Date().toISOString(),
        provider: selectedProvider,
        smartcardNumber: smartcardNumber,
        plan: `${selectedProvider} ${selectedPlanName}`,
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
      /*
       * PIN problems keep the customer on the keypad with the reason on it. A
       * mistyped PIN is not a failed payment — nothing was debited — so issuing a
       * failure receipt for it would be wrong as well as alarming.
       */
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
        type: "cable",
        amount: chosenPlan?.amount ?? 0,
        reference: `PP-CABLE-${Date.now()}`,
        timestamp: new Date().toISOString(),
        provider: selectedProvider,
        smartcardNumber: smartcardNumber,
        plan: `${selectedProvider} ${selectedPlanName}`,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        onSendAgain: () => { setStep("review"); setReceiptData(null); },
      });
      setStep("result");
      toast({ title: "Failed", description: toUserMessage(e, "bill"), variant: "destructive" });
    },
  });

  function resetForm() {
    setStep("provider");
    setSelectedProvider("");
    setSmartcardNumber("");
    setSelectedPlanName("");
    setReceiptData(null);
  }

  function goBack() {
    const stepOrder: CableStep[] = ["provider", "details", "review"];
    const idx = stepOrder.indexOf(step);
    if (idx > 0) setStep(stepOrder[idx - 1]);
  }

  /**
   * Review → PIN. Deliberately does NOT submit.
   *
   * A customer with no PIN is sent to set one rather than to a keypad the server
   * must refuse — the same branch `Transfer.tsx` takes.
   */
  function handleSubmit() {
    setPinError(null);
    setPinAttemptsLeft(null);
    if (user && !(user as any).pinReady) {
      setShowPinSetup(true);
      return;
    }
    setStep("pin");
  }

  /** Authorise and pay in one request. */
  function submitPayment(pin?: string, webauthnAuthorization?: string) {
    setPinError(null);
    setStep("processing");
    mutation.mutate({ pin, webauthnAuthorization });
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
            <p className="text-lg font-bold text-foreground">Activating Subscription</p>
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
        {step !== "provider" && (
          <button
            onClick={goBack}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            Back
          </button>
        )}

        {/* Balance */}
        <div className="flex items-center justify-between bg-primary-surface border border-primary/20 rounded-2xl px-4 py-3 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Available Balance</p>
            <p className="text-lg font-bold text-foreground">₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-primary-surface flex items-center justify-center">
            <Tv className="w-5 h-5 text-primary" />
          </div>
        </div>

        {/* STEP: PROVIDER */}
        {step === "provider" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Cable TV</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Select your TV provider</p>
            </div>

            <div className="grid grid-cols-3 gap-3">
              {PROVIDERS.map(p => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => { setSelectedProvider(p.id); setSelectedPlanName(""); setStep("details"); }}
                  className="flex flex-col items-center gap-2 p-4 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-95"
                >
                  <div className="w-12 h-12 rounded-full flex items-center justify-center" style={{ backgroundColor: p.bg }}>
                    <Tv className="w-5 h-5" style={{ color: p.color }} />
                  </div>
                  <span className="text-xs font-bold" style={{ color: p.color }}>{p.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* STEP: DETAILS */}
        {step === "details" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">{selectedProvider} Subscription</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Enter smartcard number and choose a plan</p>
            </div>

            {/* Smartcard number, with the decoder's registered holder resolved before payment. */}
            <CustomerVerifyField
              label="Smartcard / IUC Number"
              placeholder="Enter smartcard number"
              value={smartcardNumber}
              onChange={setSmartcardNumber}
              kind="cable"
              productKey={selectedProvider || null}
              /*
                The chosen package. Some cable billers resolve a name only against the specific
                bouquet, so this is passed when we have it and omitted when we do not.
              */
              itemId={selectedPlanName || undefined}
              onVerified={setVerifiedName}
              onStateChange={setVerifyState}
            />

            {/* Plans */}
            <div>
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-3">Choose Plan</p>
              <div className="space-y-2">
                {/*
                  No plans is a real state now. The list used to be a constant, so it was
                  always present — wrong, sometimes, but present. Saying "we could not load
                  the prices" is the honest answer; inventing a list is what this change
                  removed.
                */}
                {catalogueQ.isPending && plans.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Loading plans…</p>
                ) : catalogueUnavailable ? (
                  <div className="rounded-2xl border border-border/50 bg-muted/40 p-4">
                    <p className="text-sm font-medium text-foreground">
                      We couldn't load the plan list.
                    </p>
                    <button
                      type="button"
                      onClick={() => void catalogueQ.refetch()}
                      className="mt-1 text-sm font-bold text-primary"
                    >
                      Try again
                    </button>
                  </div>
                ) : null}
                {plans.map((plan: CataloguePackage) => (
                  <button
                    key={plan.planName}
                    type="button"
                    onClick={() => setSelectedPlanName(plan.planName)}
                    className={`w-full flex items-center justify-between p-4 rounded-2xl border-2 text-left transition-all active:scale-[0.99] ${
                      selectedPlanName === plan.planName ? "border-primary bg-primary/5 shadow-sm" : "border-border/50 bg-card hover:border-primary/30"
                    }`}
                  >
                    <div>
                      <p className="font-bold text-sm text-foreground">{packageName(plan)}</p>
                      <p className="text-xs text-muted-foreground mt-0.5">Monthly subscription</p>
                    </div>
                    <p className={`font-black text-base ${selectedPlanName === plan.planName ? "text-primary" : "text-foreground"}`}>
                      ₦{plan.amount.toLocaleString()}
                    </p>
                  </button>
                ))}
              </div>
            </div>

            {/*
              Summary — itemised, so the fee is visible rather than a surprise on the receipt.
              
              Package price, service fee, total payable: always all three, even when the fee is
              zero. A row that is always present and always true teaches the customer where the
              fee appears, so its absence means something. Mobile's CheckoutSheet uses the same
              three rows for the same reason.
            */}
            {chosenPlan && (
              <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-sm text-muted-foreground">{packageName(chosenPlan)}</span>
                  <span className="text-sm font-medium text-foreground" data-testid="cable-package-price">
                    ₦{chosenPlan.amount.toLocaleString()}
                  </span>
                </div>

                {utilityFee.unavailable ? (
                  /*
                    A total we cannot state is a payment we must not take. The server adds the fee
                    whether or not this request succeeded, so quoting the base as the total would
                    understate the debit — the very defect being fixed.
                  */
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-xs font-medium text-destructive" data-testid="cable-fee-error">
                      We couldn't load the service fee, so we can't show your total yet.
                    </span>
                    <button
                      type="button"
                      onClick={() => utilityFee.refetch()}
                      className="text-xs font-bold text-primary underline shrink-0"
                      data-testid="cable-fee-retry"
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
                      <span className="text-sm font-medium text-foreground" data-testid="cable-service-fee">
                        {utilityFee.fee === 0 ? "Free" : `₦${(utilityFee.fee ?? 0).toLocaleString()}`}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-border/50 pt-1.5">
                      <span className="text-sm font-semibold text-foreground">Total payable</span>
                      <span className="font-bold text-primary text-lg" data-testid="cable-total">
                        ₦{(payable ?? chosenPlan.amount).toLocaleString()}
                      </span>
                    </div>
                  </>
                )}

                {/*
                  The shortfall is named. "Insufficient balance" asks the customer to work the
                  difference out themselves; the figure is what they need for the top-up screen.
                */}
                {insufficient && (
                  <p className="text-xs text-destructive font-medium pt-1" data-testid="cable-insufficient">
                    Insufficient balance. You need ₦
                    {affordability.shortfall.toLocaleString("en-NG", { minimumFractionDigits: 2 })} more.
                  </p>
                )}
              </div>
            )}

            <Button
              className="w-full h-12 rounded-xl font-bold"
              /*
                Also blocked while the name check is in flight, or when the smartcard was not
                found. NOT blocked when verification is simply unavailable — see
                verifyBlocksPayment for why a biller outage must not stop all cable payments.
              */
              /*
                `utilityFee.unavailable` joins the list: without a fee we cannot state a total,
                and a payment whose price we cannot state must not be taken. `loading` is NOT a
                blocker — it resolves in a moment and blocking on it would make the button flicker
                disabled on every provider change.
              */
              disabled={
                insufficient ||
                utilityFee.unavailable ||
                !selectedPlanName ||
                smartcardNumber.length < 10 ||
                verifyBlocksPayment(verifyState)
              }
              onClick={() => {
                if (smartcardNumber.length < 10) {
                  setValidationError("Smartcard number must be at least 10 digits");
                  return;
                }
                if (!selectedPlanName) {
                  setValidationError("Please select a plan");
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
              <h2 className="text-xl font-bold">Review Subscription</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Confirm your cable TV payment</p>
            </div>

            <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
              <div className="px-5 py-3 border-b border-border/40 flex items-center gap-2">
                <Tv className="w-4 h-4 text-primary" />
                <span className="text-sm font-bold text-foreground">Cable TV Subscription</span>
              </div>

              <div className="px-5 py-4 space-y-3.5">
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Provider</span>
                  <span className="text-sm font-semibold text-right text-foreground">{selectedProvider}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Smartcard Number</span>
                  <span className="text-sm font-semibold text-right text-foreground">{smartcardNumber}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Plan</span>
                  <span className="text-sm font-semibold text-right text-foreground">{chosenPlan ? packageName(chosenPlan) : ""}</span>
                </div>
                <div className="border-t border-border/40 pt-3 flex items-start justify-between gap-4">
                  <span className="text-xs font-bold text-foreground shrink-0">Amount</span>
                  <span className="text-base font-black text-primary">₦{chosenPlan?.amount.toLocaleString()}</span>
                </div>
              </div>
            </div>

            <Button
              className="w-full h-14 rounded-2xl text-base font-bold"
              onClick={handleSubmit}
              disabled={mutation.isPending}
            >
              {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2" />Processing...</> : `Subscribe Now`}
            </Button>
          </div>
        )}
      </div>

      {/* No PIN yet — offer to set one instead of a keypad the server must refuse. */}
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

      {/* The step-up itself. Closing it returns to review with the details intact —
          nothing has been sent, so nothing is half-done. */}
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
