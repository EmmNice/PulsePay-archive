import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import {
  ShieldCheck, CheckCircle2, Loader2, Lock, Clock,
  XCircle, Upload, FileText, Shield
} from "lucide-react";

const TIERS = [
  {
    tier: 0,
    label: "Unverified",
    color: "bg-muted text-muted-foreground",
    description: "Basic access only.",
    features: ["Airtime & Data", "Electricity & Cable TV"],
  },
  {
    tier: 1,
    label: "BVN Verified",
    color: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
    description: "Full wallet access.",
    features: ["Everything in Tier 0", "Bank transfers", "Virtual cards", "₦50k daily limit"],
  },
  {
    tier: 2,
    label: "NIN Verified",
    color: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
    description: "Higher limits & USD cards.",
    features: ["Everything in Tier 1", "USD virtual cards", "₦200k daily limit", "Higher transfer limits"],
  },
  {
    tier: 3,
    label: "Address Verified",
    color: "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400",
    description: "Unlimited access.",
    features: ["Everything in Tier 2", "₦2M daily limit", "No balance cap", "Full account access"],
  },
];

const NG_STATES = [
  "Abia","Adamawa","Akwa Ibom","Anambra","Bauchi","Bayelsa","Benue","Borno",
  "Cross River","Delta","Ebonyi","Edo","Ekiti","Enugu","FCT","Gombe","Imo",
  "Jigawa","Kaduna","Kano","Katsina","Kebbi","Kogi","Kwara","Lagos","Nasarawa",
  "Niger","Ogun","Ondo","Osun","Oyo","Plateau","Rivers","Sokoto","Taraba","Yobe","Zamfara",
];

function StepIndicator({ step, current }: { step: number; current: number }) {
  const done = current >= step;
  const active = current === step - 1;
  return (
    <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0 transition-colors
      ${done ? "bg-primary text-primary-foreground" : active ? "border-2 border-primary text-primary" : "border-2 border-border text-muted-foreground"}`}>
      {done ? <CheckCircle2 className="w-4 h-4" /> : step}
    </div>
  );
}

export default function KYC() {
  const { user, refetchUser } = useAuth() as any;
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [bvn, setBvn] = useState("");
  const [dob, setDob] = useState("");
  const [phone, setPhone] = useState("");
  const [nin, setNin] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [docType, setDocType] = useState("UTILITY_BILL");
  const [docFile, setDocFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const kycTier = (user as any)?.kycTier ?? 0;
  const bvnVerified = (user as any)?.bvnVerified ?? false;

  const { data: kycStatus } = useQuery<any>({ queryKey: ["/api/kyc/status"] });
  const kycStatusValue = kycStatus?.kycStatus;
  const kycRejectionReason = kycStatus?.kycRejectionReason;

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    queryClient.invalidateQueries({ queryKey: ["/api/kyc/status"] });
    if (refetchUser) refetchUser();
  };

  const tier1Mutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/kyc/tier1", { bvn, dateOfBirth: dob, phone });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Verification failed");
      return data;
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "BVN Verified", description: "Your identity has been confirmed. Tier 1 is now active." });
      setBvn(""); setDob(""); setPhone("");
    },
    onError: (e: any) => toast({ title: "Verification failed", description: e.message, variant: "destructive" }),
  });

  const ninMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/kyc/nin", { nin });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Verification failed");
      return data;
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "NIN Verified", description: "Identity confirmed. Tier 2 is now active." });
      setNin("");
    },
    onError: (e: any) => toast({ title: "Verification failed", description: e.message, variant: "destructive" }),
  });

  const tier3Mutation = useMutation({
    mutationFn: async () => {
      if (!docFile) throw new Error("Please select a document file to upload");

      // Step 1: Save address details
      const addrRes = await apiRequest("POST", "/api/kyc/address", {
        address, city, state, documentType: docType,
      });
      const addrData = await addrRes.json();
      if (!addrRes.ok) throw new Error(addrData.message || "Address submission failed");

      // If already at Tier 3 (shouldn't happen here), stop
      if (addrData.kycTier === 3) return addrData;

      // Step 2: Always upload the document (admin review required in all environments)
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
    },
    onError: (e: any) => toast({ title: "Submission failed", description: e.message, variant: "destructive" }),
  });

  return (
    <Layout>
      <div className="max-w-xl mx-auto space-y-6">

        {/* Header */}
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">Identity Verification</h1>
          <p className="text-muted-foreground text-sm">Complete verification to unlock higher limits and premium features.</p>
        </div>

        {/* Current status card */}
        <div className="rounded-2xl border bg-gradient-to-br from-primary/8 to-primary/3 p-5 flex items-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-primary/15 flex items-center justify-center shrink-0">
            <Shield className="w-7 h-7 text-primary" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider mb-1">Verification Level</p>
            <div className="flex items-center gap-2">
              <span className="text-2xl font-bold">Tier {kycTier}</span>
              <Badge className={`${TIERS[kycTier]?.color ?? "bg-muted"} text-xs`}>
                {TIERS[kycTier]?.label ?? "Unknown"}
              </Badge>
            </div>
          </div>
        </div>

        {/* Tier grid */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {TIERS.map((t) => (
            <div
              key={t.tier}
              className={`rounded-xl border p-3 space-y-2 transition-all
                ${t.tier === kycTier ? "border-primary bg-primary/5 ring-1 ring-primary/20" : "bg-card"}
                ${t.tier < kycTier ? "opacity-70" : ""}`}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-muted-foreground">Tier {t.tier}</span>
                {t.tier <= kycTier
                  ? <CheckCircle2 className="w-3.5 h-3.5 text-green-500" />
                  : <Lock className="w-3.5 h-3.5 text-muted-foreground/50" />}
              </div>
              <p className="text-xs font-semibold leading-tight">{t.label}</p>
              <ul className="space-y-1">
                {t.features.map((f) => (
                  <li key={f} className="text-[10px] text-muted-foreground flex items-start gap-1.5">
                    <CheckCircle2 className="w-2.5 h-2.5 text-primary/50 mt-0.5 shrink-0" />
                    {f}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        {/* Steps */}
        <div className="space-y-4">

          {/* ── Step 1: BVN ── */}
          <div className="flex gap-4">
            <div className="flex flex-col items-center">
              <StepIndicator step={1} current={kycTier} />
              {kycTier < 2 && <div className="w-px flex-1 bg-border mt-2" />}
            </div>
            <div className="flex-1 pb-4">
              {!bvnVerified ? (
                <Card className="border-0 shadow-sm ring-1 ring-border/60">
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm font-semibold">BVN Verification</CardTitle>
                    <CardDescription className="text-xs">Enter your Bank Verification Number to confirm your identity and unlock wallet features.</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Bank Verification Number (BVN)</Label>
                      <Input
                        placeholder="Enter your 11-digit BVN"
                        maxLength={11}
                        value={bvn}
                        onChange={(e) => setBvn(e.target.value.replace(/\D/g, ""))}
                        className="h-11"
                        data-testid="input-bvn"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Date of Birth</Label>
                      <Input
                        type="date"
                        value={dob}
                        onChange={(e) => setDob(e.target.value)}
                        className="h-11"
                        data-testid="input-dob"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs font-medium">Phone Number</Label>
                      <Input
                        placeholder="Phone number linked to your BVN"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        className="h-11"
                        data-testid="input-kyc-phone"
                      />
                    </div>
                    <div className="flex items-center gap-2 py-2.5 px-3 rounded-xl bg-muted/60 text-xs text-muted-foreground">
                      <ShieldCheck className="w-4 h-4 shrink-0 text-primary/70" />
                      <span>Your information is encrypted and processed securely. We never store sensitive identity data.</span>
                    </div>
                    <Button
                      className="w-full h-11 font-semibold"
                      disabled={bvn.length !== 11 || !dob || !phone || tier1Mutation.isPending}
                      onClick={() => tier1Mutation.mutate()}
                      data-testid="button-verify-bvn"
                    >
                      {tier1Mutation.isPending
                        ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Verifying Identity...</>
                        : <><ShieldCheck className="w-4 h-4 mr-2" /> Verify BVN</>}
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <div className="flex items-center gap-3 p-4 rounded-xl bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800">
                  <CheckCircle2 className="w-5 h-5 text-green-600 dark:text-green-400 shrink-0" />
                  <div>
                    <p className="text-sm font-semibold text-green-800 dark:text-green-300">BVN Verified</p>
                    <p className="text-xs text-green-700 dark:text-green-400 mt-0.5">Transfers and virtual cards are now active on your account.</p>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* ── Step 2: NIN ── */}
          {kycTier >= 1 && (
            <div className="flex gap-4">
              <div className="flex flex-col items-center">
                <StepIndicator step={2} current={kycTier} />
                {kycTier < 3 && <div className="w-px flex-1 bg-border mt-2" />}
              </div>
              <div className="flex-1 pb-4">
                {kycTier < 2 ? (
                  <Card className="border-0 shadow-sm ring-1 ring-border/60">
                    <CardHeader className="pb-3">
                      <CardTitle className="text-sm font-semibold">NIN Verification</CardTitle>
                      <CardDescription className="text-xs">Provide your National Identification Number to unlock USD cards and increased daily limits.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="space-y-1.5">
                        <Label className="text-xs font-medium">National Identification Number (NIN)</Label>
                        <Input
                          placeholder="Enter your 11-digit NIN"
                          maxLength={11}
                          value={nin}
                          onChange={(e) => setNin(e.target.value.replace(/\D/g, ""))}
                          className="h-11"
                          data-testid="input-nin"
                        />
                      </div>
                      <div className="flex items-center gap-2 py-2.5 px-3 rounded-xl bg-muted/60 text-xs text-muted-foreground">
                        <ShieldCheck className="w-4 h-4 shrink-0 text-primary/70" />
                        <span>Your information is encrypted and processed securely. We never store sensitive identity data.</span>
                      </div>
                      <Button
                        className="w-full h-11 font-semibold"
                        disabled={nin.length !== 11 || ninMutation.isPending}
                        onClick={() => ninMutation.mutate()}
                        data-testid="button-verify-nin"
                      >
                        {ninMutation.isPending
                          ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Verifying Identity...</>
                          : <><ShieldCheck className="w-4 h-4 mr-2" /> Verify NIN</>}
                      </Button>
                    </CardContent>
                  </Card>
                ) : (
                  <div className="flex items-center gap-3 p-4 rounded-xl bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800">
                    <CheckCircle2 className="w-5 h-5 text-green-600 dark:text-green-400 shrink-0" />
                    <div>
                      <p className="text-sm font-semibold text-green-800 dark:text-green-300">NIN Verified</p>
                      <p className="text-xs text-green-700 dark:text-green-400 mt-0.5">USD cards and higher limits are now active on your account.</p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── Step 3: Address + Document ── */}
          {kycTier >= 2 && (
            <div className="flex gap-4">
              <div className="flex flex-col items-center">
                <StepIndicator step={3} current={kycTier} />
              </div>
              <div className="flex-1">
                {kycTier >= 3 ? (
                  <div className="flex items-center gap-3 p-4 rounded-xl bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800">
                    <CheckCircle2 className="w-5 h-5 text-purple-600 dark:text-purple-400 shrink-0" />
                    <div>
                      <p className="text-sm font-semibold text-purple-800 dark:text-purple-300">Address Verified</p>
                      <p className="text-xs text-purple-700 dark:text-purple-400 mt-0.5">Unlimited limits and full account access are now active.</p>
                    </div>
                  </div>
                ) : kycStatusValue === "PENDING_REVIEW" ? (
                  <div className="flex items-center gap-3 p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800">
                    <Clock className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
                    <div>
                      <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">Document Under Review</p>
                      <p className="text-xs text-amber-700 dark:text-amber-400 mt-0.5">Our compliance team is reviewing your submission. You'll be notified within 24 hours.</p>
                    </div>
                  </div>
                ) : kycStatusValue === "REJECTED" ? (
                  <div className="p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 space-y-2">
                    <div className="flex items-center gap-3">
                      <XCircle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0" />
                      <p className="text-sm font-semibold text-red-800 dark:text-red-300">Verification Unsuccessful</p>
                    </div>
                    {kycRejectionReason && (
                      <p className="text-xs text-red-700 dark:text-red-400 ml-8">{kycRejectionReason}</p>
                    )}
                    <p className="text-xs text-red-600/80 dark:text-red-400/80 ml-8">Please resubmit with a valid document, or contact our support team for assistance.</p>
                  </div>
                ) : (
                  <Card className="border-0 shadow-sm ring-1 ring-border/60">
                    <CardHeader className="pb-3">
                      <CardTitle className="text-sm font-semibold">Address & Document Verification</CardTitle>
                      <CardDescription className="text-xs">Provide your residential address and a supporting document to unlock unlimited limits.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="space-y-1.5">
                        <Label className="text-xs font-medium">Street Address</Label>
                        <Input
                          placeholder="e.g. 12 Marina Street"
                          value={address}
                          onChange={(e) => setAddress(e.target.value)}
                          className="h-11"
                          data-testid="input-address"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                          <Label className="text-xs font-medium">City</Label>
                          <Input
                            placeholder="e.g. Lagos"
                            value={city}
                            onChange={(e) => setCity(e.target.value)}
                            className="h-11"
                            data-testid="input-city"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label className="text-xs font-medium">State</Label>
                          <Select value={state} onValueChange={setState}>
                            <SelectTrigger className="h-11" data-testid="select-state">
                              <SelectValue placeholder="Select state" />
                            </SelectTrigger>
                            <SelectContent>
                              {NG_STATES.map((s) => (
                                <SelectItem key={s} value={s}>{s}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <Label className="text-xs font-medium">Document Type</Label>
                        <Select value={docType} onValueChange={setDocType}>
                          <SelectTrigger className="h-11" data-testid="select-doc-type">
                            <SelectValue />
                          </SelectTrigger>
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
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".jpg,.jpeg,.png,.pdf,.webp"
                          className="hidden"
                          onChange={(e) => setDocFile(e.target.files?.[0] ?? null)}
                          data-testid="input-doc-file"
                        />
                      </div>
                      <div className="flex items-center gap-2 py-2.5 px-3 rounded-xl bg-muted/60 text-xs text-muted-foreground">
                        <ShieldCheck className="w-4 h-4 shrink-0 text-primary/70" />
                        <span>Documents are reviewed by our compliance team and handled in accordance with CBN regulations.</span>
                      </div>
                      <Button
                        className="w-full h-11 font-semibold"
                        disabled={!address || !city || !state || tier3Mutation.isPending}
                        onClick={() => tier3Mutation.mutate()}
                        data-testid="button-submit-tier3"
                      >
                        {tier3Mutation.isPending
                          ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Submitting...</>
                          : <><ShieldCheck className="w-4 h-4 mr-2" /> Submit for Verification</>}
                      </Button>
                    </CardContent>
                  </Card>
                )}
              </div>
            </div>
          )}

        </div>
      </div>
    </Layout>
  );
}
