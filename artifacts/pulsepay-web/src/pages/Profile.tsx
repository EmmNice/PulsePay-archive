import { useRef, useState } from "react";
import { AvatarPicker } from "@/components/AvatarPicker";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { CheckCircle2, X } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient, API_BASE } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toUserMessage } from "@/lib/errors";
import { accountStanding } from "@/lib/accountTier";

const TIER_STYLE: Record<number, { badgeColor: string; ring: string }> = {
  0: { badgeColor: "bg-warning-surface text-warning", ring: "ring-warning/30" },
  1: { badgeColor: "bg-info-surface text-info",       ring: "ring-info/30" },
  2: { badgeColor: "bg-success-surface text-success", ring: "ring-success/30" },
  3: { badgeColor: "bg-primary-surface text-accent-foreground", ring: "ring-primary/30" },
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

export default function Profile() {
  const { user } = useAuth();
  const { toast } = useToast();

  const kycTier = (user as any)?.kycTier ?? 0;
  const standing = accountStanding(user);
  const tierCfg = {
    ...(TIER_STYLE[kycTier] ?? TIER_STYLE[0]!),
    label: standing.label,
    badge: standing.badge ?? standing.label,
  };
  const initials = (((user as any)?.firstName?.[0] || "") + ((user as any)?.lastName?.[0] || "") || "U").toUpperCase();
  const fullName = [user?.firstName, (user as any)?.middleName, user?.lastName].filter(Boolean).join(" ") || "—";
  const allowNameEdit = !!(user as any)?.allowNameEdit;

  const gender = (() => {
    const raw = String((user as any)?.gender ?? "").trim();
    if (!raw) return null;
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  })();

  const address = (() => {
    const composed = String((user as any)?.address ?? "").trim();
    if (composed) return composed;
    const parts = [
      (user as any)?.streetAddress,
      (user as any)?.city,
      (user as any)?.lga,
      (user as any)?.state,
    ]
      .map((p) => String(p ?? "").trim())
      .filter(Boolean);
    return parts.length ? parts.join(", ") : null;
  })();

  const identityOnFile = (() => {
    const held = [
      (user as any)?.bvnOnFile ? "BVN" : null,
      (user as any)?.ninOnFile ? "NIN" : null,
    ].filter(Boolean) as string[];
    return held.length ? `${held.join(" and ")} on file` : null;
  })();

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
            {}
            <InfoRow
              label="Phone"
              value={(user as any)?.phone || "—"}
              verified={!!(user as any)?.phoneVerified}
            />
            <InfoRow label="Date of Birth" value={(user as any)?.dateOfBirth || "Not provided"} />
            {}
            {gender && <InfoRow label="Gender" value={gender} />}
            {address && <InfoRow label="Address" value={address} />}
            {identityOnFile && <InfoRow label="Identity" value={identityOnFile} verified />}
          </div>
        </div>

        {}

        {}
        {(user as any)?.createdAt && (
          <p className="text-center text-xs text-muted-foreground/60 mt-2">
            PulsePay member since {new Date((user as any).createdAt).toLocaleDateString("en-NG", { month: "long", year: "numeric" })}
          </p>
        )}
      </div>
    </Layout>
  );
}
