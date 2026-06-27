import { useState } from "react";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { Link } from "wouter";
import { ShieldCheck, Mail, Phone, User, ChevronRight, Settings, Pencil, X } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";

const TIER_LABELS: Record<number, { label: string; color: string }> = {
  0: { label: "Tier 0 — Unverified", color: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400" },
  1: { label: "Tier 1 — Naira Active", color: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" },
  2: { label: "Tier 2 — Cards Active", color: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400" },
  3: { label: "Tier 3 — Full Access", color: "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400" },
};

function InfoRow({ icon: Icon, label, value }: { icon: React.ElementType; label: string; value: string }) {
  return (
    <div className="flex items-center gap-4 py-3.5 border-b border-border/40 last:border-0">
      <div className="w-9 h-9 rounded-xl bg-muted flex items-center justify-center shrink-0">
        <Icon className="w-4 h-4 text-muted-foreground" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-widest">{label}</p>
        <p className="font-semibold text-sm text-foreground mt-0.5 truncate">{value || "—"}</p>
      </div>
    </div>
  );
}

export default function Profile() {
  const { user } = useAuth();
  const { toast } = useToast();
  const kycTier = (user as any)?.kycTier ?? 0;
  const tierInfo = TIER_LABELS[kycTier] ?? TIER_LABELS[0];
  const initials = (((user as any)?.firstName?.[0] || "") + ((user as any)?.lastName?.[0] || "") || "U").toUpperCase();
  const fullName = [user?.firstName, user?.lastName].filter(Boolean).join(" ") || "—";
  const allowNameEdit = !!(user as any)?.allowNameEdit;

  const [showEdit, setShowEdit] = useState(false);
  const [editFirstName, setEditFirstName] = useState(user?.firstName || "");
  const [editLastName, setEditLastName] = useState((user as any)?.lastName || "");

  const updateMutation = useMutation({
    mutationFn: async (data: { firstName: string; lastName: string }) => {
      const res = await apiRequest("PATCH", "/api/auth/profile", data);
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      setShowEdit(false);
      toast({ title: "Name updated", description: "Your name has been saved successfully." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5">

        {/* Avatar + name header */}
        <div className="flex flex-col items-center text-center pt-4 pb-2">
          <div className="w-20 h-20 rounded-2xl overflow-hidden ring-4 ring-primary/15 shadow-lg shadow-primary/10 mb-4">
            {user?.profileImageUrl ? (
              <img src={user.profileImageUrl} alt="Profile" className="w-full h-full object-cover" />
            ) : (
              <div className="w-full h-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-2xl">
                {initials}
              </div>
            )}
          </div>
          <h2 className="text-xl font-bold text-foreground" data-testid="text-profile-name">{fullName}</h2>
          <p className="text-sm text-muted-foreground mt-0.5" data-testid="text-profile-email">{user?.email || "—"}</p>
          <span className={`mt-3 inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold ${tierInfo.color}`} data-testid="badge-kyc-tier">
            <ShieldCheck className="w-3.5 h-3.5" />
            {tierInfo.label}
          </span>
        </div>

        {/* Personal info */}
        <div className="rounded-2xl border border-border/50 bg-card px-5">
          <InfoRow icon={User} label="Full Name" value={fullName} />
          <InfoRow icon={Mail} label="Email Address" value={user?.email || "—"} />
          <InfoRow icon={Phone} label="Phone Number" value={(user as any)?.phone || "Not added"} />
        </div>

        {/* Name edit — shown only when admin has unlocked it */}
        {allowNameEdit && (
          <div className="rounded-2xl border border-primary/30 bg-primary/5 dark:bg-primary/10">
            <button
              className="w-full flex items-center justify-between px-5 py-4"
              onClick={() => {
                setShowEdit(v => !v);
                if (!showEdit) {
                  setEditFirstName(user?.firstName || "");
                  setEditLastName((user as any)?.lastName || "");
                }
              }}
              data-testid="profile-edit-name-toggle"
            >
              <div className="flex items-center gap-3">
                {showEdit ? <X className="w-4 h-4 text-primary" /> : <Pencil className="w-4 h-4 text-primary" />}
                <div className="text-left">
                  <p className="font-semibold text-sm text-primary">Update Your Name</p>
                  <p className="text-xs text-muted-foreground mt-0.5">One-time edit granted by support</p>
                </div>
              </div>
            </button>

            {showEdit && (
              <div className="px-5 pb-5 space-y-3 border-t border-primary/20">
                <div className="space-y-1 pt-3">
                  <Label className="text-xs">First Name</Label>
                  <Input
                    value={editFirstName}
                    onChange={e => setEditFirstName(e.target.value)}
                    placeholder="First name"
                    className="rounded-xl h-10 text-sm"
                    data-testid="input-edit-firstname"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Last Name</Label>
                  <Input
                    value={editLastName}
                    onChange={e => setEditLastName(e.target.value)}
                    placeholder="Last name"
                    className="rounded-xl h-10 text-sm"
                    data-testid="input-edit-lastname"
                  />
                </div>
                <Button
                  className="w-full rounded-xl h-10 text-sm font-semibold"
                  disabled={updateMutation.isPending || !editFirstName.trim()}
                  onClick={() => updateMutation.mutate({ firstName: editFirstName.trim(), lastName: editLastName.trim() })}
                  data-testid="button-save-name"
                >
                  {updateMutation.isPending ? "Saving..." : "Save Name"}
                </Button>
                <p className="text-[11px] text-muted-foreground text-center">
                  This permission will auto-expire after you save.
                </p>
              </div>
            )}
          </div>
        )}

        {/* KYC card */}
        <Link href="/kyc">
          <div
            className="rounded-2xl border border-border/50 bg-card px-5 py-4 flex items-center gap-4 hover:border-primary/30 hover:shadow-sm transition-all cursor-pointer active:scale-[0.98]"
            data-testid="card-kyc-link"
          >
            <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm text-foreground">Identity Verification</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {kycTier >= 2
                  ? "Fully verified — Tier 2 Active"
                  : kycTier >= 1
                    ? "Tier 1 active — Verify address to unlock cards"
                    : "Complete KYC to unlock transfers & cards"}
              </p>
            </div>
            <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
          </div>
        </Link>

        {/* Settings shortcut */}
        <Link href="/settings">
          <div
            className="rounded-2xl border border-border/50 bg-card px-5 py-4 flex items-center gap-4 hover:border-primary/30 hover:shadow-sm transition-all cursor-pointer active:scale-[0.98]"
            data-testid="link-settings"
          >
            <div className="w-9 h-9 rounded-xl bg-muted flex items-center justify-center shrink-0">
              <Settings className="w-4 h-4 text-muted-foreground" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm text-foreground">Account Settings</p>
              <p className="text-xs text-muted-foreground mt-0.5">Security, preferences, and more</p>
            </div>
            <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
          </div>
        </Link>

      </div>
    </Layout>
  );
}
