import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { ShieldCheck, CheckCircle2, AlertCircle, Loader2, Lock } from "lucide-react";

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
];

export default function KYC() {
  const { user, refetchUser } = useAuth() as any;
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [bvn, setBvn] = useState("");
  const [dob, setDob] = useState("");
  const [phone, setPhone] = useState("");

  const kycTier = (user as any)?.kycTier ?? 0;
  const bvnVerified = (user as any)?.bvnVerified ?? false;

  const verifyMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/kyc/verify-bvn", { bvn, dateOfBirth: dob, phone });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      if (refetchUser) refetchUser();
      toast({ title: "BVN Verified!", description: data.message || "Your identity has been verified successfully." });
      setBvn("");
      setDob("");
      setPhone("");
    },
    onError: (e: any) => {
      toast({ title: "Verification failed", description: e.message, variant: "destructive" });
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
        <div className="grid gap-3 sm:grid-cols-2">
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

        {/* BVN verification form */}
        {!bvnVerified ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">BVN Verification (Tier 1)</CardTitle>
              <CardDescription>Enter your BVN and date of birth to verify your identity with NIBSS via Monnify.</CardDescription>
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
                disabled={bvn.length !== 11 || !dob || !phone || verifyMutation.isPending}
                onClick={() => verifyMutation.mutate()}
                data-testid="button-verify-bvn"
              >
                {verifyMutation.isPending ? (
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
                <p className="font-semibold text-green-800 dark:text-green-300">BVN Verified</p>
                <p className="text-sm text-green-700 dark:text-green-400">Your identity has been verified. All Tier 1 features are unlocked.</p>
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </Layout>
  );
}
