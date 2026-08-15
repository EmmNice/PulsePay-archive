import { useRef, useState } from "react";
import { AvatarPicker } from "@/components/AvatarPicker";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { CheckCircle2, Pencil, X } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient, API_BASE } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toUserMessage } from "@/lib/errors";

/**
 * KYC tier presentation.
 *
 * Only the avatar ring and the single status chip use this now — the tier
 * progress stepper that used to live on this page belongs to the KYC page, and
 * the tier badge belongs to My account. Kept here purely so the photo ring
 * reflects verification state.
 */
const TIER_CONFIG: Record<number, { label: string; badge: string; badgeColor: string; ring: string }> = {
  0: { label: "Unverified",   badge: "Tier 0", badgeColor: "bg-warning-surface text-warning", ring: "ring-warning/30" },
  1: { label: "BVN Verified", badge: "Tier 1", badgeColor: "bg-info-surface text-info",       ring: "ring-info/30" },
  2: { label: "Full KYC",     badge: "Tier 2", badgeColor: "bg-success-surface text-success", ring: "ring-success/30" },
  3: { label: "Premium",      badge: "Tier 3", badgeColor: "bg-primary-surface text-accent-foreground", ring: "ring-primary/30" },
};

function InfoRow({ label, value, verified }: { label: string; value: string; verified?: boolean }) {
  return (
    <div className="flex items-start justify-between py-3.5 border-b border-border/40 last:border-0">
      <span className="text-xs text-muted-foreground font-medium uppercase tracking-wider w-28 shrink-0 pt-0.5">{label}</span>
      <div className="flex items-center gap-2 text-right">
        <span className="text-sm font-semibold text-foreground">{value}</span>
        {verified && <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />}
      </div>
    </div>
  );
}

/**
 * Personal details.
 *
 * This page used to open on its own hub — a second identity card, a second tier
 * badge, a second account-number panel, a duplicate KYC link and rows into
 * Settings and Support. My account (/account) owns the account area and the KYC
 * page owns verification progress, so the hub is gone and this page is now only
 * what its name says: the customer's personal information.
 */
export default function Profile() {
  const { user } = useAuth();
  const { toast } = useToast();

  const kycTier = (user as any)?.kycTier ?? 0;
  const tierCfg = TIER_CONFIG[kycTier] ?? TIER_CONFIG[0];
  const initials = (((user as any)?.firstName?.[0] || "") + ((user as any)?.lastName?.[0] || "") || "U").toUpperCase();
  const fullName = [user?.firstName, (user as any)?.middleName, user?.lastName].filter(Boolean).join(" ") || "—";
  const allowNameEdit = !!(user as any)?.allowNameEdit;

  const [showNameEdit, setShowNameEdit] = useState(false);
  const [editFirstName, setEditFirstName] = useState(user?.firstName || "");
  const [editMiddleName, setEditMiddleName] = useState((user as any)?.middleName || "");
  const [editLastName, setEditLastName] = useState((user as any)?.lastName || "");
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const updateMutation = useMutation({
    mutationFn: async (data: { firstName: string; middleName: string; lastName: string }) => {
      const res = await apiRequest("PATCH", "/api/auth/profile", data);
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      setShowNameEdit(false);
      toast({ title: "Name updated", description: "Your name has been saved." });
    },
    onError: (e: any) => toast({ title: "Error", description: toUserMessage(e, "generic"), variant: "destructive" }),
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
      toast({ title: "Photo updated" });
    },
    onError: (e: any) => { setAvatarPreview(null); toast({ title: "Upload failed", description: toUserMessage(e, "generic"), variant: "destructive" }); },
  });

  // Save a chosen DiceBear avatar URL directly
  const selectAvatarMutation = useMutation({
    mutationFn: async (avatarUrl: string) => {
      const res = await apiRequest("PATCH", "/api/auth/profile/avatar-url", { avatarUrl });
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      toast({ title: "Avatar updated" });
    },
    onError: (e: any) => toast({ title: "Error", description: toUserMessage(e, "generic"), variant: "destructive" }),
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

  return (
    <Layout title="Personal details">
      <div className="max-w-md mx-auto pb-10">
        <div className="flex flex-col items-center mb-8">
          <div className="relative">
            <div className={`w-24 h-24 rounded-2xl overflow-hidden ring-4 shadow-lg ${tierCfg.ring}`}>
              {avatarSrc
                ? <img src={avatarSrc} alt="Profile" className="w-full h-full object-cover" />
                : <div className="w-full h-full bg-primary-fill flex items-center justify-center text-primary-foreground font-black text-3xl">{initials}</div>
              }
            </div>
            <AvatarPicker
              currentUrl={avatarSrc}
              onSelectAvatar={url => selectAvatarMutation.mutate(url)}
              onSelectFile={file => avatarMutation.mutate(file)}
              uploading={avatarMutation.isPending}
            />
            <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={handleAvatarChange} />
          </div>
          <p className="font-bold text-lg text-foreground mt-4">{fullName}</p>
          <span className={`text-xs font-bold px-3 py-1 rounded-full mt-1.5 ${tierCfg.badgeColor}`}>
            {tierCfg.badge} · {tierCfg.label}
          </span>
        </div>

        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4">
          <div className="px-5 pt-4 pb-1">
            <p className="text-caption font-bold text-muted-foreground uppercase tracking-wider mb-1">Personal Information</p>
          </div>
          <div className="px-5 pb-3">
            <InfoRow label="Full Name" value={fullName} />
            <InfoRow label="Email" value={user?.email || "—"} verified />
            <InfoRow label="Phone" value={(user as any)?.phone || "—"} />
            <InfoRow label="Date of Birth" value={(user as any)?.dateOfBirth || "Not provided"} />
            <InfoRow label="Account No." value={(user as any)?.accountNumber || "—"} />
          </div>
        </div>

        {/* Name edit */}
        {allowNameEdit && (
          <div className="rounded-2xl border border-primary/30 bg-primary/5 dark:bg-primary/10 overflow-hidden mb-4">
            <button className="w-full flex items-center justify-between px-5 py-4"
              onClick={() => { setShowNameEdit(v => !v); if (!showNameEdit) { setEditFirstName(user?.firstName || ""); setEditMiddleName((user as any)?.middleName || ""); setEditLastName((user as any)?.lastName || ""); } }}>
              <div className="flex items-center gap-3">
                {showNameEdit ? <X className="w-4 h-4 text-primary" /> : <Pencil className="w-4 h-4 text-primary" />}
                <div>
                  <p className="font-semibold text-sm text-primary">Update Your Name</p>
                  <p className="text-xs text-muted-foreground">One-time edit granted by support</p>
                </div>
              </div>
            </button>
            {showNameEdit && (
              <div className="px-5 pb-5 space-y-3 border-t border-primary/20">
                <div className="space-y-1 pt-3"><Label className="text-xs">First Name</Label>
                  <Input value={editFirstName} onChange={e => setEditFirstName(e.target.value)} placeholder="First name" className="rounded-xl h-10 text-sm" /></div>
                <div className="space-y-1"><Label className="text-xs">Middle Name</Label>
                  <Input value={editMiddleName} onChange={e => setEditMiddleName(e.target.value)} placeholder="Middle name (optional)" className="rounded-xl h-10 text-sm" /></div>
                <div className="space-y-1"><Label className="text-xs">Last Name</Label>
                  <Input value={editLastName} onChange={e => setEditLastName(e.target.value)} placeholder="Last name" className="rounded-xl h-10 text-sm" /></div>
                <button className="w-full h-12 rounded-xl bg-primary-fill text-primary-foreground text-sm font-bold hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50"
                  disabled={updateMutation.isPending || !editFirstName.trim()}
                  onClick={() => updateMutation.mutate({ firstName: editFirstName.trim(), middleName: editMiddleName.trim(), lastName: editLastName.trim() })}>
                  {updateMutation.isPending ? "Saving..." : "Save Name"}
                </button>
                <p className="text-caption text-muted-foreground text-center">Permission auto-expires after saving.</p>
              </div>
            )}
          </div>
        )}

        {/* Member since */}
        {(user as any)?.createdAt && (
          <p className="text-center text-xs text-muted-foreground/60 mt-2">
            PulsePay member since {new Date((user as any).createdAt).toLocaleDateString("en-NG", { month: "long", year: "numeric" })}
          </p>
        )}
      </div>
    </Layout>
  );
}
