import { useRef, useState } from "react";
import { useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import {
  ShieldCheck, User, ChevronRight, Settings, Camera,
  ArrowLeft, Mail, Phone, CheckCircle2, Pencil, X, Loader2,
} from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient, API_BASE } from "@/lib/queryClient";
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

type View = "hub" | "details";

export default function Profile() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();

  const kycTier = (user as any)?.kycTier ?? 0;
  const tierInfo = TIER_LABELS[kycTier] ?? TIER_LABELS[0];
  const initials = (((user as any)?.firstName?.[0] || "") + ((user as any)?.lastName?.[0] || "") || "U").toUpperCase();
  const fullName = [user?.firstName, (user as any)?.middleName, user?.lastName].filter(Boolean).join(" ") || "—";
  const allowNameEdit = !!(user as any)?.allowNameEdit;

  const [view, setView] = useState<View>("hub");
  const [showNameEdit, setShowNameEdit] = useState(false);
  const [editFirstName, setEditFirstName] = useState(user?.firstName || "");
  const [editMiddleName, setEditMiddleName] = useState((user as any)?.middleName || "");
  const [editLastName, setEditLastName] = useState((user as any)?.lastName || "");
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const kycSummary =
    kycTier >= 3 ? "Verification complete" :
    kycTier >= 2 ? "Tap to view verification milestones" :
    kycTier >= 1 ? "Tap to view verification milestones" :
    "Tap to view verification milestones";

  const updateMutation = useMutation({
    mutationFn: async (data: { firstName: string; middleName: string; lastName: string }) => {
      const res = await apiRequest("PATCH", "/api/auth/profile", data);
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      setShowNameEdit(false);
      toast({ title: "Name updated", description: "Your name has been saved successfully." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const avatarMutation = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append("avatar", file);
      const res = await fetch(`${API_BASE}/api/auth/profile/avatar`, {
        method: "POST", credentials: "include", body: formData,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Upload failed");
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      toast({ title: "Photo updated", description: "Your profile photo has been saved." });
    },
    onError: (e: any) => {
      setAvatarPreview(null);
      toast({ title: "Upload failed", description: e.message, variant: "destructive" });
    },
  });

  const handleAvatarChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setAvatarPreview(reader.result as string);
    reader.readAsDataURL(file);
    avatarMutation.mutate(file);
  };

  const avatarSrc = avatarPreview || user?.profileImageUrl || null;

  if (view === "details") {
    return (
      <Layout>
        <div className="max-w-md mx-auto select-none">
          <button
            onClick={() => { setView("hub"); setShowNameEdit(false); }}
            className="flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors mb-6"
            data-testid="button-back-to-hub"
          >
            <ArrowLeft className="w-4 h-4" />
            Back
          </button>

          <h2 className="text-xl font-bold mb-6">Profile Details</h2>

          <div className="flex flex-col items-center mb-8">
            <div className="relative">
              <div className="w-24 h-24 rounded-2xl overflow-hidden ring-4 ring-primary/15 shadow-lg shadow-primary/10">
                {avatarSrc ? (
                  <img src={avatarSrc} alt="Profile" className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-3xl">
                    {initials}
                  </div>
                )}
              </div>
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={avatarMutation.isPending}
                className="absolute -bottom-2 -right-2 w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center shadow-md hover:bg-primary/90 transition-colors"
                data-testid="button-upload-avatar"
              >
                {avatarMutation.isPending
                  ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  : <Camera className="w-3.5 h-3.5" />}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={handleAvatarChange}
                data-testid="input-avatar-file"
              />
            </div>
            <p className="text-xs text-muted-foreground mt-3">Tap camera to update photo</p>
          </div>

          <div className="space-y-3">

            {allowNameEdit ? (
              <div className="rounded-2xl border border-primary/30 bg-primary/5 dark:bg-primary/10">
                <button
                  className="w-full flex items-center justify-between px-5 py-4"
                  onClick={() => {
                    setShowNameEdit(v => !v);
                    if (!showNameEdit) {
                      setEditFirstName(user?.firstName || "");
                      setEditMiddleName((user as any)?.middleName || "");
                      setEditLastName((user as any)?.lastName || "");
                    }
                  }}
                  data-testid="button-toggle-name-edit"
                >
                  <div className="flex items-center gap-3">
                    {showNameEdit ? <X className="w-4 h-4 text-primary" /> : <Pencil className="w-4 h-4 text-primary" />}
                    <div className="text-left">
                      <p className="font-semibold text-sm text-primary">Update Your Name</p>
                      <p className="text-xs text-muted-foreground mt-0.5">One-time edit granted by support</p>
                    </div>
                  </div>
                </button>
                {showNameEdit && (
                  <div className="px-5 pb-5 space-y-3 border-t border-primary/20">
                    <div className="space-y-1 pt-3">
                      <Label className="text-xs">First Name</Label>
                      <Input value={editFirstName} onChange={e => setEditFirstName(e.target.value)} placeholder="First name" className="rounded-xl h-10 text-sm" data-testid="input-edit-firstname" />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Middle Name</Label>
                      <Input value={editMiddleName} onChange={e => setEditMiddleName(e.target.value)} placeholder="Middle name (optional)" className="rounded-xl h-10 text-sm" data-testid="input-edit-middlename" />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Last Name</Label>
                      <Input value={editLastName} onChange={e => setEditLastName(e.target.value)} placeholder="Last name" className="rounded-xl h-10 text-sm" data-testid="input-edit-lastname" />
                    </div>
                    <Button
                      className="w-full rounded-xl h-10 text-sm font-semibold"
                      disabled={updateMutation.isPending || !editFirstName.trim()}
                      onClick={() => updateMutation.mutate({ firstName: editFirstName.trim(), middleName: editMiddleName.trim(), lastName: editLastName.trim() })}
                      data-testid="button-save-name"
                    >
                      {updateMutation.isPending ? "Saving..." : "Save Name"}
                    </Button>
                    <p className="text-[11px] text-muted-foreground text-center">This permission will auto-expire after you save.</p>
                  </div>
                )}
              </div>
            ) : (
              <>
                <DetailsField label="First Name" value={user?.firstName || "—"} />
                <DetailsField label="Middle Name" value={(user as any)?.middleName || "—"} />
                <DetailsField label="Last Name" value={user?.lastName || "—"} />
              </>
            )}

            <div className="rounded-2xl border border-border/50 bg-card px-5 py-4 flex items-center gap-4">
              <div className="w-9 h-9 rounded-xl bg-muted flex items-center justify-center shrink-0">
                <Mail className="w-4 h-4 text-muted-foreground" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-widest">Email Address</p>
                <p className="font-semibold text-sm text-foreground mt-0.5 truncate" data-testid="text-details-email">{user?.email || "—"}</p>
              </div>
              <CheckCircle2 className="w-4 h-4 text-green-500 shrink-0" />
            </div>

            <div className="rounded-2xl border border-border/50 bg-card px-5 py-4 flex items-center gap-4">
              <div className="w-9 h-9 rounded-xl bg-muted flex items-center justify-center shrink-0">
                <Phone className="w-4 h-4 text-muted-foreground" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-widest">Phone Number</p>
                <p className="font-semibold text-sm text-foreground mt-0.5 truncate" data-testid="text-details-phone">{(user as any)?.phone || "Not added"}</p>
              </div>
              {(user as any)?.phone && <CheckCircle2 className="w-4 h-4 text-green-500 shrink-0" />}
            </div>

          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5 select-none">

        <div className="flex flex-col items-center text-center pt-4 pb-2">
          <div className="w-20 h-20 rounded-2xl overflow-hidden ring-4 ring-primary/15 shadow-lg shadow-primary/10 mb-4">
            {avatarSrc ? (
              <img src={avatarSrc} alt="Profile" className="w-full h-full object-cover" />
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

        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden">
          <NavRow
            icon={User}
            label="Profile Details"
            sub="View and update your personal info"
            onClick={() => setView("details")}
            testId="nav-profile-details"
          />
          <div className="h-px bg-border/40 mx-5" />
          <NavRow
            icon={ShieldCheck}
            label="Identity Verification"
            sub={kycSummary}
            onClick={() => navigate("/kyc")}
            testId="nav-identity-verification"
          />
          <div className="h-px bg-border/40 mx-5" />
          <NavRow
            icon={Settings}
            label="Account Settings"
            sub="Security, preferences, change password"
            onClick={() => navigate("/settings")}
            testId="nav-account-settings"
          />
        </div>

      </div>
    </Layout>
  );
}

function NavRow({
  icon: Icon,
  label,
  sub,
  onClick,
  testId,
}: {
  icon: React.ElementType;
  label: string;
  sub: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center gap-4 px-5 py-4 hover:bg-muted/40 active:bg-muted/60 transition-colors text-left"
      data-testid={testId}
    >
      <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
        <Icon className="w-4 h-4 text-primary" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="font-semibold text-sm text-foreground">{label}</p>
        <p className="text-xs text-muted-foreground mt-0.5">{sub}</p>
      </div>
      <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
    </button>
  );
}

function DetailsField({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-border/50 bg-card px-5 py-4">
      <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-widest">{label}</p>
      <p className="font-semibold text-sm text-foreground mt-1">{value}</p>
    </div>
  );
}
