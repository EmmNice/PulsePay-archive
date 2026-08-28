import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, API_BASE, ApiError } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { toUserMessage } from "@/lib/errors";
import { Tier2Wizard } from "@/features/kyc/Tier2Wizard";
import { DateInput } from "@/components/DateInput";
import { DATE_OF_BIRTH_RULE } from "@workspace/date-input";
import { tier2MilestoneState } from "@workspace/kyc-tier2";
import {
  ShieldCheck, CheckCircle2, Loader2, Clock,
  XCircle, Upload, FileText, ChevronRight,
} from "lucide-react";

const NG_STATES = [
  "Abia","Adamawa","Akwa Ibom","Anambra","Bauchi","Bayelsa","Benue","Borno",
  "Cross River","Delta","Ebonyi","Edo","Ekiti","Enugu","FCT","Gombe","Imo",
  "Jigawa","Kaduna","Kano","Katsina","Kebbi","Kogi","Kwara","Lagos","Nasarawa",
  "Niger","Ogun","Ondo","Osun","Oyo","Plateau","Rivers","Sokoto","Taraba","Yobe","Zamfara",
];

type View = "checklist" | "bvn" | "nin" | "address";

export default function KYC() {
  const { user, refetchUser } = useAuth() as any;
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [view, setView] = useState<View>("checklist");

  /**
   * The Tier 2 wizard's step-back handler, published by the wizard itself.
   *
   * The wizard owns its five-step draft, so only it knows what "back" means at a
   * given step; the header chevron lives out here. The ref is the join between
   * them, and it exists so there is exactly ONE back control on that screen
   * instead of the two the customer reported.
   */
  const tier2BackRef = useRef<(() => void) | null>(null);

  const [bvn, setBvn] = useState("");
  const [dob, setDob] = useState("");
  const [phone, setPhone] = useState("");
  // Fallback only — 9PSB requires a gender to open the wallet and normally
  // returns it on the verified BVN record, so this is not asked for as a
  // required field.
  const [gender, setGender] = useState("");
  // Tier 2 state lives inside Tier2Wizard — it is a five-step draft, not one field.
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [docType, setDocType] = useState("UTILITY_BILL");
  const [docFile, setDocFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // OTP step state for BVN verification
  const [otpStep, setOtpStep] = useState(false);
  const [transactionRef, setTransactionRef] = useState("");
  const [maskedPhone, setMaskedPhone] = useState("");
  /** Present only when the API reports test mode; never set in production. */
  const [sandboxOtp, setSandboxOtp] = useState<string | null>(null);
  const [otpValue, setOtpValue] = useState("");
  const [otpError, setOtpError] = useState("");
  const [identityRecovery, setIdentityRecovery] = useState<any | null>(null);
  const [recoveryClock, setRecoveryClock] = useState(Date.now());

  const kycTier = (user as any)?.kycTier ?? 0;
  const bvnVerified = (user as any)?.bvnVerified ?? false;
  const ninVerified = (user as any)?.ninVerified ?? false;

  const { data: kycStatus } = useQuery<any>({ queryKey: ["/api/kyc/status"] });
  /*
   * The accepted ID types come from the server rather than being hardcoded here.
   * The backend has accepted four document types for a while (NIN, driver's
   * licence, voter's card, passport) while this page only ever asked for a NIN, so
   * a customer without a NIN could not reach Tier 2 at all. Fetching the list also
   * means the server decides which types need an expiry date.
   */
  const { data: idTypeData } = useQuery<{ idTypes: any[]; default: string }>({
    queryKey: ["/api/kyc/id-types"],
    staleTime: 60 * 60 * 1000,
  });
  const idTypes = idTypeData?.idTypes ?? [];
  const defaultIdType = idTypeData?.default ?? "1";

  /*
   * Tier 2's presentation state, including the in-review and declined cases that
   * this page previously could not express. Shared with the mobile app.
   */
  const tier2State = tier2MilestoneState({
    kycTier,
    bvnVerified,
    ninVerified,
    identityStatus: kycStatus?.identityStatus,
  });
  const { data: identitySession } = useQuery<any>({
    queryKey: ["/api/kyc/identity-session"],
    enabled: !bvnVerified,
    staleTime: 0,
  });
  const kycStatusValue = kycStatus?.kycStatus;
  const kycRejectionReason = kycStatus?.kycRejectionReason;

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    queryClient.invalidateQueries({ queryKey: ["/api/kyc/status"] });
    queryClient.invalidateQueries({ queryKey: ["/api/kyc/identity-session"] });
    if (refetchUser) refetchUser();
  };

  // Restore the exact safe server-side state after refresh/navigation. Only the
  // opaque provider reference and masked phone reach the browser; BVN/DOB/phone
  // remain encrypted on the API server.
  useEffect(() => {
    if (identitySession?.status === "PENDING_OTP") {
      setTransactionRef(identitySession.transactionRef || "");
      setMaskedPhone(identitySession.maskedPhone || "");
      setSandboxOtp((identitySession as any).sandboxOtp ?? null);
      setIdentityRecovery(null);
      setOtpStep(true);
      setView("bvn");
    } else if (identitySession?.status === "RECOVERING" || identitySession?.status === "VERIFYING_OTP") {
      setIdentityRecovery(identitySession);
      setOtpStep(false);
      setView("bvn");
    } else if (identitySession?.status === "NONE") {
      setIdentityRecovery(null);
      setOtpStep(false);
      setTransactionRef("");
      setMaskedPhone("");
      setOtpValue("");
      setOtpError("");
    }
  }, [identitySession]);

  const tier1Mutation = useMutation({
    mutationFn: async (options?: { resume?: boolean }) => {
      const payload = options?.resume
        ? { resume: true }
        : {
            bvn, dateOfBirth: dob, phone,
            /*
             * Always sent now that the field is required. The server still prefers the
             * gender on the verified BVN record where there is one — this is the
             * fallback that guarantees a value exists, because 9PSB reject the wallet
             * outright without one ("Gender can not be null").
             */
            ...(gender ? { gender } : {}),
          };
      const res = await apiRequest("POST", "/api/kyc/tier1", payload);
      return await res.json();
    },
    onSuccess: (data: any) => {
      if (data.status === "PENDING_OTP") {
        setTransactionRef(data.transactionRef || "");
        setMaskedPhone(data.maskedPhone || "");
        setSandboxOtp(data.sandboxOtp ?? null);
        setIdentityRecovery(null);
        setOtpStep(true);
        setOtpValue("");
        setOtpError("");
        queryClient.setQueryData(["/api/kyc/identity-session"], data);
        return;
      }
      if (data.status === "RECOVERING" || data.status === "VERIFYING_OTP") {
        setIdentityRecovery(data);
        setOtpStep(false);
        setView("bvn");
        queryClient.setQueryData(["/api/kyc/identity-session"], data);
        return;
      }
      // Immediate success (e.g. FACIAL path or dev mode)
      invalidate();
      toast({ title: "BVN Verified", description: "Your identity has been confirmed. Tier 1 is now active." });
      setBvn(""); setDob(""); setPhone(""); setGender("");
      setIdentityRecovery(null);
      setView("checklist");
    },
    onError: (e: any) => {
      // Backward-compatible recovery for an older API replica that still emits
      // the duplicate state as 409 while a rolling deployment is in progress.
      if (e instanceof ApiError && e.status === 409 && /progress|duplicate/i.test(e.message)) {
        const retryAt = new Date(Date.now() + 15_000).toISOString();
        setIdentityRecovery({
          status: "RECOVERING",
          code: "IDENTITY_CHECK_IN_PROGRESS",
          retryAt,
          retryAfterSeconds: 15,
          message: "Your BVN check is still in progress. We will safely resume it without asking you to start over.",
        });
        return;
      }
      toast({ title: "Verification failed", description: toUserMessage(e, "kyc"), variant: "destructive" });
    },
  });

  useEffect(() => {
    if (!identityRecovery) return;
    setRecoveryClock(Date.now());
    const timer = window.setInterval(() => setRecoveryClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [identityRecovery]);

  const recoveryRetrySeconds = identityRecovery?.retryAt
    ? Math.max(0, Math.ceil((new Date(identityRecovery.retryAt).getTime() - recoveryClock) / 1000))
    : 0;

  useEffect(() => {
    if (!identityRecovery?.expiresAt) return;
    if (new Date(identityRecovery.expiresAt).getTime() > recoveryClock) return;
    setIdentityRecovery(null);
    setOtpStep(false);
    setTransactionRef("");
    setMaskedPhone("");
    queryClient.invalidateQueries({ queryKey: ["/api/kyc/identity-session"] });
  }, [identityRecovery, recoveryClock, queryClient]);

  const otpVerifyMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/kyc/verify-otp", { transactionRef, otp: otpValue });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "OTP verification failed");
      return data;
    },
    onSuccess: (data: any) => {
      invalidate();
      // Identity can be verified while account opening still fails, and that
      // used to be invisible — the customer was told to "check back shortly"
      // forever. Report it as a warning rather than a success in that case.
      if (data?.accountProvisioningError) {
        toast({
          title: "Identity verified — account setup incomplete",
          description: data.accountProvisioningError,
          variant: "destructive",
        });
      } else {
        toast({ title: "BVN Verified", description: "Your identity has been confirmed. Tier 1 is now active." });
      }
      // Reset all BVN/OTP state
      setBvn(""); setDob(""); setPhone(""); setGender("");
      setIdentityRecovery(null);
      setOtpStep(false); setTransactionRef(""); setMaskedPhone(""); setOtpValue(""); setOtpError("");
      setView("checklist");
    },
    onError: (e: any) => {
      if (e instanceof ApiError && e.code === "OTP_SESSION_EXPIRED") {
        setOtpStep(false);
        setTransactionRef("");
        setMaskedPhone("");
        setOtpValue("");
        setIdentityRecovery(null);
        queryClient.invalidateQueries({ queryKey: ["/api/kyc/identity-session"] });
        toast({
          title: "Verification code expired",
          description: "Start BVN verification again to receive a new code.",
          variant: "destructive",
        });
        return;
      }
      setOtpError(e.message || "Invalid or expired OTP. Please try again.");
    },
  });

  /*
   * There is deliberately no `ninMutation` here any more.
   *
   * It posted `{ nin }` to /api/kyc/nin, which the provider adapter always rejected
   * for a missing document bundle. `Tier2Wizard` owns that submission now, and
   * keeping a one-field version around would invite someone to wire it back up.
   */

  const tier3Mutation = useMutation({
    mutationFn: async () => {
      if (!docFile) throw new Error("Please select a document file to upload");
      const addrRes = await apiRequest("POST", "/api/kyc/address", { address, city, state, documentType: docType });
      const addrData = await addrRes.json();
      if (!addrRes.ok) throw new Error(addrData.message || "Address submission failed");
      if (addrData.kycTier === 3) return addrData;
      const formData = new FormData();
      formData.append("document", docFile);
      const docRes = await fetch(`${API_BASE}/api/kyc/address/upload`, {
        method: "POST", credentials: "include", body: formData,
      });
      const docData = await docRes.json();
      if (!docRes.ok) throw new Error(docData.message || "Document upload failed");
      return docData;
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "Submitted for Review", description: "Your document is pending admin review. You'll be notified once approved." });
      setAddress(""); setCity(""); setState(""); setDocFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      setView("checklist");
    },
    onError: (e: any) => toast({ title: "Submission failed", description: toUserMessage(e, "kyc"), variant: "destructive" }),
  });

  if (view === "bvn") {
    return (
      /*
       * The header chevron is the only back control on this view.
       *
       * It is given an explicit handler because this page navigates within itself
       * with `view`/`otpStep` state, not the router: browser history would leave
       * KYC altogether, so the OTP step used to carry its own "Back to BVN form"
       * link under the shell's chevron. Two back controls, one of which silently
       * left the page. Now the chevron steps back through the flow — OTP entry to
       * the BVN form, and the BVN form to the checklist.
       */
      <Layout
        onBack={() => {
          if (otpStep) {
            setOtpStep(false);
            setOtpValue("");
            setOtpError("");
            setTransactionRef("");
            setMaskedPhone("");
            return;
          }
          setView("checklist");
        }}
      >
        <div className="max-w-md mx-auto select-none">
          {identityRecovery ? (
            <>
              <h2 className="text-xl font-bold mb-1">Verification in progress</h2>
              <p className="text-sm text-muted-foreground mb-6">
                We're finishing your BVN check. Your details are securely saved, so you can leave this page and return without starting over.
              </p>

              <div className="space-y-4" data-testid="kyc-recovery-panel">
                <div className="rounded-xl border border-primary/15 bg-primary/5 p-4 space-y-3">
                  <div className="flex items-start gap-3">
                    <div className="mt-0.5 rounded-full bg-primary/10 p-2">
                      <Clock className="h-4 w-4 text-primary" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-semibold">No need to submit your BVN again</p>
                      <p className="text-xs text-muted-foreground">
                        {identityRecovery.message || "We can safely continue the verification already in progress."}
                      </p>
                    </div>
                  </div>
                </div>

                <Button
                  className="w-full h-11 font-semibold"
                  disabled={recoveryRetrySeconds > 0 || tier1Mutation.isPending}
                  onClick={() => {
                    if (identityRecovery.status === "VERIFYING_OTP") {
                      setTransactionRef(identityRecovery.transactionRef || "");
                      setMaskedPhone(identityRecovery.maskedPhone || "");
                      setIdentityRecovery(null);
                      setOtpStep(true);
                      return;
                    }
                    tier1Mutation.mutate({ resume: true });
                  }}
                  data-testid="button-resume-bvn"
                >
                  {identityRecovery.status === "VERIFYING_OTP" && recoveryRetrySeconds > 0 ? (
                    <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Checking verification code...</>
                  ) : identityRecovery.status === "VERIFYING_OTP" ? (
                    <><ShieldCheck className="w-4 h-4 mr-2" /> Retry verification code</>
                  ) : tier1Mutation.isPending ? (
                    <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Resuming...</>
                  ) : recoveryRetrySeconds > 0 ? (
                    <><Clock className="w-4 h-4 mr-2" /> Continue in {recoveryRetrySeconds}s</>
                  ) : (
                    <><ShieldCheck className="w-4 h-4 mr-2" /> Continue verification</>
                  )}
                </Button>

                {identityRecovery.status === "RECOVERING" && identityRecovery.transactionRef && (
                  <Button
                    variant="outline"
                    className="w-full h-11 font-semibold"
                    onClick={() => {
                      setTransactionRef(identityRecovery.transactionRef);
                      setMaskedPhone(identityRecovery.maskedPhone || "");
                      setIdentityRecovery(null);
                      setOtpStep(true);
                      setOtpValue("");
                      setOtpError("");
                    }}
                    data-testid="button-enter-existing-otp"
                  >
                    I already received a verification code
                  </Button>
                )}

                <p className="text-center text-xs text-muted-foreground">
                  If an OTP was already sent, the next step will open the code entry screen.
                </p>
              </div>
            </>
          ) : otpStep ? (
            <>
              {/* OTP Verification Step */}
              <h2 className="text-xl font-bold mb-1">Enter Verification Code</h2>
              <p className="text-sm text-muted-foreground mb-6">
                Enter the 6-digit verification code to complete BVN verification.
              </p>

              <div className="space-y-4">
                {/*
                  The sandbox test code is shown only when the server says this
                  deployment is in test mode (`sandboxOtp` is absent from the
                  response entirely in production).

                  This banner used to be hardcoded and unconditional, so a live
                  customer would have been told that a fixed code completes BVN
                  verification — wrong, and an invitation to distrust the whole
                  step. Real deployments now get the masked destination instead,
                  which is the only thing the provider actually tells us.
                */}
                {sandboxOtp ? (
                  <div className="flex items-center gap-2 py-2.5 px-3 rounded-xl bg-warning-surface border border-warning/30 text-xs text-muted-foreground">
                    <ShieldCheck className="w-4 h-4 shrink-0 text-warning" />
                    <span>
                      Test mode: the code is sent to the number on the test record
                      {maskedPhone ? <> ({maskedPhone})</> : null}, so use the fixed test code{" "}
                      <strong className="text-foreground">{sandboxOtp}</strong>. The session expires after 15 minutes.
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 py-2.5 px-3 rounded-xl bg-primary/5 border border-primary/10 text-xs text-muted-foreground">
                    <ShieldCheck className="w-4 h-4 shrink-0 text-primary/70" />
                    <span>
                      {maskedPhone
                        ? <>We sent a 6-digit code to <strong className="text-foreground">{maskedPhone}</strong>, the number on your BVN record.</>
                        : <>We sent a 6-digit code to the phone number registered on your BVN.</>}
                      {" "}The session expires after 15 minutes.
                    </span>
                  </div>
                )}

                <div className="space-y-2">
                  <Label className="text-xs font-medium">Verification Code</Label>
                  <Input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    placeholder="Enter 6-digit code"
                    value={otpValue}
                    onChange={(e) => {
                      setOtpValue(e.target.value.replace(/\D/g, "").slice(0, 6));
                      setOtpError("");
                    }}
                    className={`text-center text-2xl tracking-[0.5em] font-mono h-14 ${otpError ? "border-destructive" : ""}`}
                    data-testid="input-kyc-otp"
                  />
                  {otpError && <p className="text-xs text-destructive" role="alert">{otpError}</p>}
                </div>

                <Button
                  className="w-full h-11 font-semibold"
                  disabled={otpValue.length < 6 || otpVerifyMutation.isPending}
                  onClick={() => otpVerifyMutation.mutate()}
                  data-testid="button-verify-kyc-otp"
                >
                  {otpVerifyMutation.isPending ? (
                    <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Verifying...</>
                  ) : (
                    <><ShieldCheck className="w-4 h-4 mr-2" /> Verify OTP</>
                  )}
                </Button>

                {/* No inline back link: the header chevron returns to the BVN form. */}
              </div>
            </>
          ) : (
            <>
              {/* BVN Input Form */}
              <h2 className="text-xl font-bold mb-1">BVN Verification</h2>
              <p className="text-sm text-muted-foreground mb-6">Enter your Bank Verification Number to confirm your identity and unlock wallet features.</p>
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Bank Verification Number (BVN)</Label>
                  <Input placeholder="Enter your 11-digit BVN" maxLength={11} value={bvn} onChange={(e) => setBvn(e.target.value.replace(/\D/g, ""))} className="h-11" data-testid="input-bvn" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Date of Birth</Label>
                  <DateInput value={dob} onChange={setDob} rule={DATE_OF_BIRTH_RULE} className="h-11" data-testid="input-dob" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Phone Number</Label>
                  <Input placeholder="Phone number linked to your BVN" value={phone} onChange={(e) => setPhone(e.target.value)} className="h-11" data-testid="input-kyc-phone" />
                </div>
                {/*
                  REQUIRED, and it used to be optional. That optionality is what
                  stranded customers.
                  
                  9PSB will not open a wallet without a gender — their own words,
                  verbatim from the sandbox: `"message": "Gender can not be null"`.
                  The reasoning for making it optional was that the value is
                  "normally" read off the verified BVN record. But "normally" was
                  doing too much work: when the record came back without one, our
                  code correctly refused to guess, provisioning failed, and the
                  customer was left verified with no account number and nothing they
                  could do about it. That was the single most frequent provisioning
                  failure.
                  
                  Asking for it up front costs one tap from a customer who already
                  knows the answer, and it removes the failure entirely — we can
                  always satisfy the provider because we always hold the value. The
                  BVN record still WINS when it carries a gender; this is what makes
                  sure there is something to fall back to.
                */}
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Gender</Label>
                  <Select value={gender} onValueChange={setGender}>
                    <SelectTrigger className="h-11" data-testid="select-kyc-gender">
                      <SelectValue placeholder="As registered on your BVN" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="male">Male</SelectItem>
                      <SelectItem value="female">Female</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center gap-2 py-2.5 px-3 rounded-xl bg-muted/60 text-xs text-muted-foreground">
                  <ShieldCheck className="w-4 h-4 shrink-0 text-primary/70" />
                  <span>Your information is encrypted and processed securely.</span>
                </div>
                <Button className="w-full h-11 font-semibold" disabled={bvn.length !== 11 || !dob || !phone || !gender || tier1Mutation.isPending} onClick={() => tier1Mutation.mutate(undefined)} data-testid="button-verify-bvn">
                  {tier1Mutation.isPending ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Verifying Identity...</> : <><ShieldCheck className="w-4 h-4 mr-2" /> Verify BVN</>}
                </Button>
              </div>
            </>
          )}
        </div>
      </Layout>
    );
  }

  /*
   * Tier 2 is the 9PSB wallet upgrade, not a NIN lookup.
   *
   * This view used to be a single 11-digit NIN field posting `{ nin }`, which could
   * never succeed: `PsbAdapter.upgradeWalletTier` requires the full WaaS §6a
   * document bundle and rejects the call locally without it, so every attempt came
   * back "Missing required document fields" and rendered as "Verification failed".
   * The wizard collects the bundle the provider actually asks for, using the same
   * shared logic as the mobile app (`@workspace/kyc-tier2`).
   */
  if (view === "nin") {
    return (
      /*
       * The chevron drives the wizard's own step-back (see `backRef` on
       * Tier2Wizard), falling back to the checklist before the wizard has
       * published a handler. The wizard no longer draws a second Back button of
       * its own directly beneath it.
       */
      <Layout onBack={() => (tier2BackRef.current ? tier2BackRef.current() : setView("checklist"))}>
        <Tier2Wizard
          backRef={tier2BackRef}
          idTypes={idTypes}
          defaultIdType={defaultIdType}
          onCancel={() => setView("checklist")}
          rejectionReason={kycStatus?.identityStatus === "FAILED" ? kycStatus?.kycRejectionReason : null}
          onSubmitted={({ pending, message }) => {
            invalidate();
            toast({
              title: pending ? "Submitted for verification" : "Identity verified",
              description:
                message ??
                (pending
                  ? "We're reviewing your documents. We'll update your tier as soon as it completes."
                  : "Tier 2 is now active."),
            });
            setView("checklist");
          }}
        />
      </Layout>
    );
  }

  if (view === "address") {
    return (
      /* Back to the checklist, not out of KYC — this view is a `view` state, not a route. */
      <Layout onBack={() => setView("checklist")}>
        <div className="max-w-md mx-auto select-none">
          <h2 className="text-xl font-bold mb-1">Document & Address Verification</h2>
          <p className="text-sm text-muted-foreground mb-6">Provide your residential address and a supporting document to unlock unlimited limits.</p>

          {kycStatusValue === "REJECTED" && (
            <div className="mb-4 p-4 rounded-xl bg-destructive-surface border border-destructive/20 space-y-1">
              <div className="flex items-center gap-2">
                <XCircle className="w-4 h-4 text-destructive shrink-0" />
                <p className="text-sm font-semibold text-destructive">Previous submission rejected</p>
              </div>
              {kycRejectionReason && <p className="text-xs text-destructive/80 ml-6">{kycRejectionReason}</p>}
            </div>
          )}

          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Street Address</Label>
              <Input placeholder="" value={address} onChange={(e) => setAddress(e.target.value)} className="h-11" data-testid="input-address" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">City</Label>
                <Input placeholder="" value={city} onChange={(e) => setCity(e.target.value)} className="h-11" data-testid="input-city" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">State</Label>
                <Select value={state} onValueChange={setState}>
                  <SelectTrigger className="h-11" data-testid="select-state"><SelectValue placeholder="Select state" /></SelectTrigger>
                  <SelectContent>{NG_STATES.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Document Type</Label>
              <Select value={docType} onValueChange={setDocType}>
                <SelectTrigger className="h-11" data-testid="select-doc-type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="UTILITY_BILL">Utility Bill</SelectItem>
                  <SelectItem value="BANK_STATEMENT">Bank Statement</SelectItem>
                  <SelectItem value="GOVERNMENT_ID">Government-issued ID</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Upload Document</Label>
              <div
                className="border-2 border-dashed border-border/70 rounded-xl p-6 text-center cursor-pointer hover:border-primary/50 hover:bg-muted/20 transition-all"
                onClick={() => fileInputRef.current?.click()}
                data-testid="upload-zone-tier3"
              >
                {docFile ? (
                  <div className="flex items-center justify-center gap-2">
                    <FileText className="w-5 h-5 text-primary" />
                    <span className="text-sm font-medium truncate max-w-[200px]">{docFile.name}</span>
                    <span className="text-xs text-muted-foreground shrink-0">({(docFile.size / 1024).toFixed(0)} KB)</span>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="w-10 h-10 rounded-full bg-muted flex items-center justify-center mx-auto">
                      <Upload className="w-5 h-5 text-muted-foreground" />
                    </div>
                    <div>
                      <p className="text-sm font-medium">Click to upload document</p>
                      <p className="text-xs text-muted-foreground mt-0.5">JPG, PNG, PDF or WebP · Max 5 MB</p>
                    </div>
                  </div>
                )}
              </div>
              <input ref={fileInputRef} type="file" accept=".jpg,.jpeg,.png,.pdf,.webp" className="hidden" onChange={(e) => setDocFile(e.target.files?.[0] ?? null)} data-testid="input-doc-file" />
            </div>
            <div className="flex items-center gap-2 py-2.5 px-3 rounded-xl bg-muted/60 text-xs text-muted-foreground">
              <ShieldCheck className="w-4 h-4 shrink-0 text-primary/70" />
              <span>Your document is reviewed by our compliance team within 24 hours.</span>
            </div>
            <Button
              className="w-full h-11 font-semibold"
              disabled={!address.trim() || !city.trim() || !state || !docFile || tier3Mutation.isPending}
              onClick={() => tier3Mutation.mutate()}
              data-testid="button-submit-address"
            >
              {tier3Mutation.isPending ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Submitting...</> : <><Upload className="w-4 h-4 mr-2" /> Submit for Review</>}
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  const doc3Status: "verified" | "pending" | "rejected" | "action" =
    kycTier >= 3 ? "verified" :
    kycStatusValue === "PENDING_REVIEW" ? "pending" :
    kycStatusValue === "REJECTED" ? "rejected" : "action";

  return (
    <Layout>
      <div className="max-w-md mx-auto select-none">

        {/*
          The heading answers "why am I here", which the previous copy ("Tap to
          view verification milestones") did not. A customer arrives from Generate
          Account, so the first line names that goal.
        */}
        <div className="space-y-1 mb-6">
          <h1 className="text-2xl font-bold tracking-tight">
            {kycTier >= 3 ? "Verification complete" : "Complete your verification"}
          </h1>
          <p className="text-muted-foreground text-sm">
            {kycTier >= 3
              ? "Every milestone is verified. Your account has the highest limits."
              : kycTier >= 1
                ? "Your account is verified. Complete the remaining steps to raise your limits."
                : "To generate your PulsePay account, we need to verify your identity."}
          </p>
        </div>

        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden space-y-0">

          <MilestoneRow
            num={1}
            label="BVN Verification"
            sub="Bank Verification Number"
            status={bvnVerified ? "verified" : "action"}
            onAction={() => setView("bvn")}
            testId="milestone-bvn"
          />
          <div className="h-px bg-border/40 mx-5" />

          {/*
            Tier 2 is reviewed asynchronously by 9PSB, so it has a real Pending
            window and a Declined outcome. This row used to read
            `ninVerified ? "verified" : bvnVerified ? "action" : "locked"`, which
            showed an upgrade under review as an untouched, tappable step — inviting
            a second submission of a bundle already with the provider — and gave a
            declined upgrade no indication at all. Derived from the shared helper so
            the mobile app cannot describe the same state differently.
          */}
          <MilestoneRow
            num={2}
            label="NIN Verification"
            sub={
              tier2State === "pending"
                ? "Under review"
                : tier2State === "rejected"
                  ? kycStatus?.kycRejectionReason || "Not approved — please resubmit"
                  : "National Identification Number"
            }
            status={tier2State}
            onAction={() => setView("nin")}
            testId="milestone-nin"
          />
          <div className="h-px bg-border/40 mx-5" />

          <MilestoneRow
            num={3}
            label="Document & Address Verification"
            sub="Proof of address review"
            /*
             * Unlocked once identity is verified — by the NIN flag OR by having reached
             * Tier 2, which is the same test the shared `tier2MilestoneState` uses.
             *
             * Gating on the raw `ninVerified` column alone produced a screen that
             * contradicted itself: NIN showed "Verified" while this step showed "Locked".
             * `ninVerified` is only written by 9PSB's approval webhook, so a customer at
             * Tier 2 by any other route — an admin override, or the `correctedTier`
             * promotion in /api/kyc/status — was told their identity was verified and
             * simultaneously refused the next step, with nothing on screen to explain it.
             *
             * `kycTier >= 2` IS "identity verified" as far as this product is concerned;
             * that is what the tier means.
             */
            status={doc3Status === "action" ? (ninVerified || kycTier >= 2 ? "action" : "locked") : doc3Status}
            onAction={() => setView("address")}
            testId="milestone-address"
          />

        </div>

        <div className="mt-6 rounded-2xl border border-border/40 bg-muted/30 p-4 space-y-2">
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Your Progress</p>
          <div className="flex items-center gap-3">
            <div className="flex-1 h-2 rounded-full bg-border/50 overflow-hidden">
              <div
                className="h-full rounded-full bg-primary transition-all duration-500"
                style={{ width: `${Math.round((kycTier / 3) * 100)}%` }}
              />
            </div>
            <span className="text-xs font-bold text-foreground tabular-nums">{Math.round((kycTier / 3) * 100)}%</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {kycTier === 0 && "Start with BVN verification to unlock wallet transfers."}
            {kycTier === 1 && "BVN verified. Add your NIN to unlock USD cards."}
            {kycTier === 2 && "NIN verified. Submit address documents for full access."}
            {kycTier === 3 && "All verifications complete. You have full account access."}
          </p>
        </div>

      </div>
    </Layout>
  );
}

/*
 * `BackButton` used to be declared here. It was never rendered — dead since the
 * views were given the shell header — and leaving a ready-made inline back
 * control in the file is an invitation to reintroduce the double back arrow.
 */

function MilestoneRow({
  num,
  label,
  sub,
  status,
  onAction,
  testId,
}: {
  num: number;
  label: string;
  sub: string;
  status: "verified" | "pending" | "rejected" | "action" | "locked";
  onAction: () => void;
  testId: string;
}) {
  const isClickable = status === "action" || status === "rejected";

  return (
    <div
      className={`flex items-center gap-3 px-5 py-4 overflow-hidden ${isClickable ? "cursor-pointer hover:bg-muted/40 active:bg-muted/60 transition-colors" : ""}`}
      onClick={isClickable ? onAction : undefined}
      data-testid={testId}
    >
      {/* Step number / status icon */}
      <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 text-sm font-bold
        ${status === "verified" ? "bg-success-surface text-success"
        : status === "pending" ? "bg-warning-surface text-warning"
        : status === "rejected" ? "bg-destructive-surface text-destructive"
        : "bg-muted text-muted-foreground"}`}
      >
        {status === "verified" ? <CheckCircle2 className="w-4 h-4" /> : num}
      </div>

      {/* Label + sub — flex-1 min-w-0 guarantees text truncates before pushing badges off-screen */}
      <div className="flex-1 min-w-0 overflow-hidden">
        <p className="font-semibold text-sm text-foreground truncate">{label}</p>
        <p className="text-xs text-muted-foreground mt-0.5 truncate">{sub}</p>
      </div>

      {/* Status badge — shrink-0 so it never gets squeezed on small screens */}
      {status === "verified" && (
        <span className="shrink-0 text-micro font-bold px-2 py-0.5 rounded-full bg-success-surface text-success whitespace-nowrap">
          Verified
        </span>
      )}
      {status === "pending" && (
        <span className="shrink-0 flex items-center gap-1 text-micro font-bold px-2 py-0.5 rounded-full bg-warning-surface text-warning whitespace-nowrap">
          <Clock className="w-3 h-3 shrink-0" />
          Pending
        </span>
      )}
      {status === "rejected" && (
        <span className="shrink-0 text-micro font-bold px-2 py-0.5 rounded-full bg-destructive-surface text-destructive whitespace-nowrap">
          Resubmit
        </span>
      )}
      {status === "action" && <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />}
      {status === "locked" && (
        <span className="shrink-0 text-micro font-medium text-muted-foreground/60 whitespace-nowrap">Locked</span>
      )}
    </div>
  );
}
