import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { ShieldCheck, CheckCircle2, AlertCircle, Loader2, Lock, Clock, XCircle } from "lucide-react";

const TIERS = [
  {
    tier: 0,
    label: "Unverified",
    color: "bg-muted text-muted-foreground",
    description: "Basic access — VTU purchases only.",
    features: ["Airtime & Data", "Electricity & Cable TV"],
  },
  {
    tier: 1,
    label: "BVN Verified",
    color: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
    description: "Full wallet access — transfers, virtual cards.",
    features: ["Everything in Tier 0", "Internal & bank transfers", "Virtual card creation", "Higher limits"],
  },
  {
    tier: 2,
    label: "Full KYC",
    color: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
    description: "Maximum limits — USD cards, premium features.",
    features: ["Everything in Tier 1", "USD virtual cards", "Maximum daily limits", "Premium support"],
  },
];

const NG_STATES = [
  "Abia","Adamawa","Akwa Ibom","Anambra","Bauchi","Bayelsa","Benue","Borno",
  "Cross River","Delta","Ebonyi","Edo","Ekiti","Enugu","FCT","Gombe","Imo",
  "Jigawa","Kaduna","Kano","Katsina","Kebbi","Kogi","Kwara","Lagos","Nasarawa",
  "Niger","Ogun","Ondo","Osun","Oyo","Plateau","Rivers","Sokoto","Taraba","Yobe","Zamfara",
];

export default function KYC() {
  const { user, refetchUser } = useAuth() as any;
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [bvn, setBvn] = useState("");
  const [dob, setDob] = useState("");
  const [phone, setPhone] = useState("");

  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [docType, setDocType] = useState("UTILITY_BILL");

  const kycTier = (user as any)?.kycTier ?? 0;
  const bvnVerified = (user as any)?.bvnVerified ?? false;

  const { data: kycStatus } = useQuery<any>({
    queryKey: ["/api/kyc/status"],
  });

  const allaweeStatus = kycStatus?.allaweeStatus;
  const kycRejectionReason = kycStatus?.kycRejectionReason;
  const kycStatusValue = kycStatus?.kycStatus;

  const tier1Mutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/kyc/tier1", { bvn, dateOfBirth: dob, phone });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      queryClient.invalidateQueries({ queryKey: ["/api/kyc/status"] });
      if (refetchUser) refetchUser();
      toast({ title: "BVN Verified!", description: data.message || "Tier 1 unlocked successfully." });
      setBvn(""); setDob(""); setPhone("");
    },
    onError: (e: any) => {
      toast({ title: "Verification failed", description: e.message, variant: "destructive" });
    },
  });

  const tier2Mutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/kyc/address", {
        address, city, state, documentType: docType,
      });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/kyc/status"] });
      toast({ title: "Address Submitted", description: data.message || "Verification in progress." });
      setAddress(""); setCity(""); setState("");
    },
    onError: (e: any) => {
      toast({ title: "Submission failed", description: e.message, variant: "destructive" });
    },
  });

  return (
    <Layout>
      <div className="max-w-xl mx-auto space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Identity Verification</h1>
          <p className="text-muted-foreground mt-1">Verify your identity to unlock full wallet features.</p>
        </div>

        {/* Current tier */}
        <Card className="border-primary/20 bg-primary/5">
          <CardContent className="flex items-center gap-4 pt-4 pb-4">
            <div className="w-12 h-12 rounded-2xl bg-primary/20 flex items-center justify-center">
              <ShieldCheck className="w-6 h-6 text-primary" />
            </div>
            <div>
              <p className="text-sm text-muted-foreground">Current Tier</p>
              <div className="flex items-center gap-2 mt-0.5">
                <p className="text-xl font-bold">Tier {kycTier}</p>
                <Badge className={TIERS[kycTier]?.color ?? "bg-muted"}>
                  {TIERS[kycTier]?.label ?? "Unknown"}
                </Badge>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Tier benefits */}
        <div className="grid gap-3 sm:grid-cols-3">
          {TIERS.map((t) => (
            <Card key={t.tier} className={`${t.tier === kycTier ? "border-primary ring-1 ring-primary/20" : ""}`}>
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-sm">Tier {t.tier}</CardTitle>
                  {t.tier <= kycTier ? (
                    <CheckCircle2 className="w-4 h-4 text-green-500" />
                  ) : (
                    <Lock className="w-4 h-4 text-muted-foreground" />
                  )}
                </div>
                <CardDescription className="text-xs">{t.description}</CardDescription>
              </CardHeader>
              <CardContent className="pb-3">
                <ul className="space-y-1">
                  {t.features.map((f) => (
                    <li key={f} className="text-xs text-muted-foreground flex items-center gap-1.5">
                      <CheckCircle2 className="w-3 h-3 text-primary/60" />
                      {f}
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          ))}
        </div>

        {/* ── Tier 1: BVN Verification ─────────────────────────── */}
        {!bvnVerified ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Step 1 — BVN Verification (Tier 1)</CardTitle>
              <CardDescription>Verify your BVN with NIBSS via Monnify to unlock transfers and virtual cards.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1">
                <Label>BVN (11 digits)</Label>
                <Input
                  placeholder="12345678901"
                  maxLength={11}
                  value={bvn}
                  onChange={(e) => setBvn(e.target.value.replace(/\D/g, ""))}
                  data-testid="input-bvn"
                />
              </div>
              <div className="space-y-1">
                <Label>Date of Birth</Label>
                <Input
                  type="date"
                  value={dob}
                  onChange={(e) => setDob(e.target.value)}
                  data-testid="input-dob"
                />
              </div>
              <div className="space-y-1">
                <Label>Phone Number on BVN</Label>
                <Input
                  placeholder="08012345678"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  data-testid="input-kyc-phone"
                />
              </div>
              <div className="flex items-start gap-2 p-3 rounded-xl bg-muted/50 text-xs text-muted-foreground">
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-primary/60" />
                <span>Your BVN is verified through Monnify (NIBSS licensed). We do not store your BVN — only your verification status.</span>
              </div>
              <Button
                className="w-full"
                disabled={bvn.length !== 11 || !dob || !phone || tier1Mutation.isPending}
                onClick={() => tier1Mutation.mutate()}
                data-testid="button-verify-bvn"
              >
                {tier1Mutation.isPending ? (
                  <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Verifying...</>
                ) : (
                  <><ShieldCheck className="w-4 h-4 mr-2" /> Verify BVN</>
                )}
              </Button>
            </CardContent>
          </Card>
        ) : (
          <Card className="border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20">
            <CardContent className="flex items-center gap-3 pt-4 pb-4">
              <CheckCircle2 className="w-6 h-6 text-green-600 dark:text-green-400" />
              <div>
                <p className="font-semibold text-green-800 dark:text-green-300">BVN Verified ✓</p>
                <p className="text-sm text-green-700 dark:text-green-400">Tier 1 is active. All transfer and card features are unlocked.</p>
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── Tier 2: Address & Document Verification ──────────── */}
        {kycTier >= 1 && kycTier < 2 && (
          <>
            {allaweeStatus === "PENDING_ADDRESS" ? (
              <Card className="border-yellow-200 dark:border-yellow-800 bg-yellow-50 dark:bg-yellow-900/20">
                <CardContent className="flex items-center gap-3 pt-4 pb-4">
                  <Clock className="w-6 h-6 text-yellow-600 dark:text-yellow-400" />
                  <div>
                    <p className="font-semibold text-yellow-800 dark:text-yellow-300">Tier 2 Review In Progress</p>
                    <p className="text-sm text-yellow-700 dark:text-yellow-400">Your documents are under review. This usually takes 1–3 business days.</p>
                  </div>
                </CardContent>
              </Card>
            ) : kycStatusValue === "REJECTED" ? (
              <Card className="border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20">
                <CardContent className="pt-4 pb-4 space-y-2">
                  <div className="flex items-center gap-3">
                    <XCircle className="w-6 h-6 text-red-600 dark:text-red-400 shrink-0" />
                    <div>
                      <p className="font-semibold text-red-800 dark:text-red-300">Tier 2 Verification Failed</p>
                      {kycRejectionReason && (
                        <p className="text-sm text-red-700 dark:text-red-400">{kycRejectionReason}</p>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-red-600 dark:text-red-400 ml-9">Please contact support for assistance with resubmission.</p>
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Step 2 — Address Verification (Tier 2)</CardTitle>
                  <CardDescription>Submit your address and a supporting document to unlock maximum limits and USD cards.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {allaweeStatus === "PENDING" && (
                    <div className="flex items-start gap-2 p-3 rounded-xl bg-blue-50 dark:bg-blue-900/20 text-xs text-blue-700 dark:text-blue-300">
                      <Loader2 className="w-4 h-4 mt-0.5 shrink-0 animate-spin" />
                      <span>Your Allawee profile is being set up. Please wait a moment before submitting your address.</span>
                    </div>
                  )}
                  <div className="space-y-1">
                    <Label>Street Address</Label>
                    <Input
                      placeholder="123 Broad Street"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      data-testid="input-address"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label>City</Label>
                      <Input
                        placeholder="Lagos"
                        value={city}
                        onChange={(e) => setCity(e.target.value)}
                        data-testid="input-city"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>State</Label>
                      <Select value={state} onValueChange={setState}>
                        <SelectTrigger data-testid="select-state">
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
                  <div className="space-y-1">
                    <Label>Document Type</Label>
                    <Select value={docType} onValueChange={setDocType}>
                      <SelectTrigger data-testid="select-doc-type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="UTILITY_BILL">Utility Bill</SelectItem>
                        <SelectItem value="BANK_STATEMENT">Bank Statement</SelectItem>
                        <SelectItem value="GOVERNMENT_ID">Government ID</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-start gap-2 p-3 rounded-xl bg-muted/50 text-xs text-muted-foreground">
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-primary/60" />
                    <span>Verification is handled by Allawee (licensed by CBN). Review typically takes 1–3 business days.</span>
                  </div>
                  <Button
                    className="w-full"
                    disabled={!address || !city || !state || tier2Mutation.isPending || allaweeStatus === "PENDING"}
                    onClick={() => tier2Mutation.mutate()}
                    data-testid="button-submit-address"
                  >
                    {tier2Mutation.isPending ? (
                      <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Submitting...</>
                    ) : (
                      <><ShieldCheck className="w-4 h-4 mr-2" /> Submit for Tier 2 Verification</>
                    )}
                  </Button>
                </CardContent>
              </Card>
            )}
          </>
        )}

        {kycTier >= 2 && (
          <Card className="border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20">
            <CardContent className="flex items-center gap-3 pt-4 pb-4">
              <CheckCircle2 className="w-6 h-6 text-green-600 dark:text-green-400" />
              <div>
                <p className="font-semibold text-green-800 dark:text-green-300">Full KYC Complete ✓</p>
                <p className="text-sm text-green-700 dark:text-green-400">All features and maximum limits are active on your account.</p>
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </Layout>
  );
}
