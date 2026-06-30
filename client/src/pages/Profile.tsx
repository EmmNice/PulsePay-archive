import { useRef, useState } from "react";
import { AvatarPicker } from "@/components/AvatarPicker";
import { useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import {
  ShieldCheck, User, ChevronRight, Settings, Camera,
  Mail, Phone, CheckCircle2, Pencil, X, Loader2,
  CreditCard, BadgeCheck, Lock, HelpCircle, Star,
} from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient, API_BASE } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const TIER_CONFIG: Record<number, { label: string; badge: string; desc: string; badgeColor: string; ring: string; icon: string }> = {
  0: { label: "Unverified",      badge: "Tier 0", desc: "Verify your BVN to unlock transfers", badgeColor: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400", ring: "ring-amber-200 dark:ring-amber-800/40", icon: "⚠" },
  1: { label: "BVN Verified",    badge: "Tier 1", desc: "Verify NIN to unlock higher limits",   badgeColor: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400", ring: "ring-emerald-200 dark:ring-emerald-800/40", icon: "✓" },
  2: { label: "Full KYC",        badge: "Tier 2", desc: "All limits unlocked",                  badgeColor: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400", ring: "ring-blue-200 dark:ring-blue-800/40", icon: "✦" },
  3: { label: "Premium",         badge: "Tier 3", desc: "Maximum access — premium member",      badgeColor: "bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400", ring: "ring-violet-200 dark:ring-violet-800/40", icon: "★" },
};

function InfoRow({ label, value, verified }: { label: string; value: string; verified?: boolean }) {
  return (
    <div className="flex items-start justify-between py-3.5 border-b border-border/40 last:border-0">
      <span className="text-xs text-muted-foreground font-medium uppercase tracking-wider w-28 shrink-0 pt-0.5">{label}</span>
      <div className="flex items-center gap-2 text-right">
        <span className="text-sm font-semibold text-foreground">{value}</span>
        {verified && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />}
      </div>
    </div>
  );
}

function NavRow({ icon: Icon, label, desc, onClick, iconBg }: { icon: any; label: string; desc?: string; onClick: () => void; iconBg: string }) {
  return (
    <button onClick={onClick}
      className="w-full flex items-center gap-4 px-5 py-4 hover:bg-muted/40 transition-colors active:scale-[0.99] text-left">
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${iconBg}`}>
        <Icon className="w-4.5 h-4.5" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold text-foreground">{label}</p>
        {desc && <p className="text-xs text-muted-foreground mt-0.5">{desc}</p>}
      </div>
      <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
    </button>
  );
}

type View = "hub" | "details";

export default function Profile() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();

  const kycTier = (user as any)?.kycTier ?? 0;
  const tierCfg = TIER_CONFIG[kycTier] ?? TIER_CONFIG[0];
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
      toast({ title: "Photo updated" });
    },
    onError: (e: any) => { setAvatarPreview(null); toast({ title: "Upload failed", description: e.message, variant: "destructive" }); },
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
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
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

  // ── Details view ──────────────────────────────────────────────────────────
  if (view === "details") {
    return (
      <Layout>
        <div className="max-w-md mx-auto pb-10">
          <h2 className="text-xl font-bold mb-6">Profile Details</h2>
          <div className="flex flex-col items-center mb-8">
            <div className="relative">
              <div className={`w-24 h-24 rounded-2xl overflow-hidden ring-4 shadow-lg ${tierCfg.ring}`}>
                {avatarSrc
                  ? <img src={avatarSrc} alt="Profile" className="w-full h-full object-cover" />
                  : <div className="w-full h-full bg-gradient-to-br from-primary to-primary/70 flex items-center justify-center text-primary-foreground font-black text-3xl">{initials}</div>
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
              <p className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider mb-1">Personal Information</p>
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
                  <button className="w-full h-12 rounded-xl bg-primary text-primary-foreground text-sm font-bold hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50"
                    disabled={updateMutation.isPending || !editFirstName.trim()}
                    onClick={() => updateMutation.mutate({ firstName: editFirstName.trim(), middleName: editMiddleName.trim(), lastName: editLastName.trim() })}>
                    {updateMutation.isPending ? "Saving..." : "Save Name"}
                  </button>
                  <p className="text-[11px] text-muted-foreground text-center">Permission auto-expires after saving.</p>
                </div>
              )}
            </div>
          )}
        </div>
      </Layout>
    );
  }

  // ── Hub view ──────────────────────────────────────────────────────────────
  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10 select-none">

        {/* Hero card */}
        <div className="relative rounded-3xl bg-gradient-to-br from-primary via-primary/90 to-primary/75 text-primary-foreground p-6 mb-5 overflow-hidden shadow-xl shadow-primary/20">
          {/* Subtle pattern */}
          <div className="absolute inset-0 opacity-[0.04]" style={{backgroundImage:"radial-gradient(circle at 30% 20%, white 1px, transparent 1px), radial-gradient(circle at 70% 80%, white 1px, transparent 1px)", backgroundSize:"40px 40px"}} />

          <div className="relative flex items-start gap-4">
            {/* Avatar */}
            <div className="relative shrink-0">
              <div className="w-20 h-20 rounded-2xl overflow-hidden ring-4 ring-white/20 shadow-lg">
                {avatarSrc
                  ? <img src={avatarSrc} alt="Profile" className="w-full h-full object-cover" />
                  : <div className="w-full h-full bg-white/20 backdrop-blur-sm flex items-center justify-center font-black text-2xl text-white">{initials}</div>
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

            {/* Name + tier */}
            <div className="flex-1 min-w-0 pt-1">
              <p className="font-black text-xl text-white leading-tight truncate">{fullName}</p>
              <p className="text-white/70 text-sm mt-0.5 truncate">{user?.email || ""}</p>
              <div className="flex items-center gap-2 mt-2.5 flex-wrap">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/20 backdrop-blur-sm text-[11px] font-bold text-white">
                  <BadgeCheck className="w-3 h-3" />
                  {tierCfg.badge} · {tierCfg.label}
                </span>
              </div>
            </div>
          </div>

          {/* Account number */}
          {(user as any)?.accountNumber && (
            <div className="relative mt-4 pt-4 border-t border-white/15">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-[10px] text-white/60 uppercase tracking-widest font-semibold">Account Number</p>
                  <p className="font-mono font-bold text-lg text-white tracking-widest mt-0.5">
                    {(user as any).accountNumber}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-[10px] text-white/60 uppercase tracking-widest font-semibold">Bank</p>
                  <p className="text-sm font-bold text-white mt-0.5">PulsePay</p>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* KYC progress bar */}
        <div className="rounded-2xl border border-border/50 bg-card p-4 mb-4">
          <div className="flex items-center justify-between mb-3">
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Verification Level</p>
            <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${tierCfg.badgeColor}`}>{tierCfg.desc}</span>
          </div>
          <div className="flex gap-1.5 mb-2.5">
            {[0,1,2,3].map(i => (
              <div key={i} className={`h-1.5 flex-1 rounded-full transition-all duration-500 ${
                i <= kycTier ? "bg-primary" : "bg-muted"
              }`} />
            ))}
          </div>
          <div className="flex justify-between">
            {["BVN", "NIN", "Address", "Premium"].map((s,i) => (
              <div key={i} className="flex flex-col items-center gap-0.5">
                <div className={`w-4 h-4 rounded-full flex items-center justify-center ${i < kycTier ? "bg-primary" : i === kycTier ? "bg-primary/30" : "bg-muted"}`}>
                  {i < kycTier && <svg className="w-2.5 h-2.5 text-primary-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><polyline points="20 6 9 17 4 12"/></svg>}
                </div>
                <span className="text-[9px] text-muted-foreground font-medium">{s}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Quick links */}
        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4 divide-y divide-border/40">
          <NavRow icon={User} label="Profile Details" desc="Name, email, phone, date of birth"
            onClick={() => setView("details")} iconBg="bg-blue-500/10 text-blue-600 dark:text-blue-400" />
          <NavRow icon={ShieldCheck} label="KYC Verification" desc={tierCfg.desc}
            onClick={() => navigate("/kyc")} iconBg="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" />
          <NavRow icon={CreditCard} label="Virtual Card" desc="Manage your PulsePay Mastercard"
            onClick={() => navigate("/virtual-card")} iconBg="bg-violet-500/10 text-violet-600 dark:text-violet-400" />
        </div>

        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4 divide-y divide-border/40">
          <NavRow icon={Settings} label="Settings" desc="Security, notifications, preferences"
            onClick={() => navigate("/settings")} iconBg="bg-slate-500/10 text-slate-600 dark:text-slate-400" />
          <NavRow icon={Lock} label="Change Password" desc="Update your account password"
            onClick={() => navigate("/settings")} iconBg="bg-amber-500/10 text-amber-600 dark:text-amber-400" />
          <NavRow icon={HelpCircle} label="Help & Support" desc="Chat with PulseAssist or live support"
            onClick={() => navigate("/support")} iconBg="bg-teal-500/10 text-teal-600 dark:text-teal-400" />
        </div>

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
