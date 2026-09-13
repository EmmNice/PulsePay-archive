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

/**
 * KYC tier presentation.
 *
 * Only the avatar ring and the single status chip use this now — the tier
 * progress stepper that used to live on this page belongs to the KYC page, and
 * the tier badge belongs to My account. Kept here purely so the photo ring
 * reflects verification state.
 */
/*
 * Only the COLOURS live here now. The label and badge come from `accountStanding`, because this
 * table used to render "Pro Tier / Tier 3" for a customer holding the Ultimate grant — the same
 * defect Account.tsx had, in its own copy. See lib/accountTier.ts.
 */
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
  const standing = accountStanding(user);
  const tierCfg = {
    ...(TIER_STYLE[kycTier] ?? TIER_STYLE[0]!),
    label: standing.label,
    /* Ultimate carries no tier badge — see accountStanding for why. */
    badge: standing.badge ?? standing.label,
  };
  const initials = (((user as any)?.firstName?.[0] || "") + ((user as any)?.lastName?.[0] || "") || "U").toUpperCase();
  const fullName = [user?.firstName, (user as any)?.middleName, user?.lastName].filter(Boolean).join(" ") || "—";
  const allowNameEdit = !!(user as any)?.allowNameEdit;

  /*
   * Details the customer supplied that this screen never showed.
   *
   * All of them already reach the client: `GET /api/auth/user` returns `toSafeUser`, which is
   * the whole users row minus a secret denylist. So these were not missing data — they were
   * data the page declined to render, while showing a field that does not exist.
   *
   * Each is conditional. Rendering "Gender: —" for somebody who has not reached the step that
   * collects it is noise, and an em dash is what made the account-number row look like a bug
   * for so long.
   */
  const gender = (() => {
    const raw = String((user as any)?.gender ?? "").trim();
    if (!raw) return null;
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  })();

  /*
   * The composed address, preferred over rebuilding it from parts.
   *
   * `users.address` is derived by `formatNigerianAddress()` server-side, so using it keeps one
   * spelling of the customer's address in the product. The fallback assembles the structured
   * columns for rows written before that column was populated.
   */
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

  /*
   * Which identity document is on file — never the number.
   *
   * `bvnOnFile` and `ninOnFile` are the presence booleans `toSafeUser` derives for exactly
   * this purpose; the encrypted values are on the secret denylist and never leave the server.
   * Showing "BVN" tells the customer their verification is recorded without putting an
   * identity number on a screen in a public place.
   */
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
            {/*
              The tick now reflects the actual flag instead of being unconditional. Mobile
              already did this; web asserted every number was verified, including one changed
              five minutes ago through PATCH /api/auth/profile, which explicitly clears
              `phoneVerified` precisely because the new number is unproven.
            */}
            <InfoRow
              label="Phone"
              value={(user as any)?.phone || "—"}
              verified={!!(user as any)?.phoneVerified}
            />
            <InfoRow label="Date of Birth" value={(user as any)?.dateOfBirth || "Not provided"} />
            {/*
              ── The ACCOUNT NO. row is gone ────────────────────────────────────
              It read `user.accountNumber`, and there is no such field: the users table has no
              account-number column, and the number lives in `virtual_accounts` behind
              GET /api/virtual-account. So it rendered an em dash for every customer who had
              ever looked at it, verified or not. Mobile had already diagnosed and fixed the
              same read — see hooks/useAccountNumber.ts — and this page was never migrated.

              Not re-pointed at the right source, removed: the account number has its own
              panel on My account, with the copy affordance that makes it useful. A second
              read-only copy here was duplication that happened to be broken.

              What replaces it is what was actually asked for — the details the customer gave
              us — every one of which was already on the /api/auth/user response and simply
              not rendered.
            */}
            {gender && <InfoRow label="Gender" value={gender} />}
            {address && <InfoRow label="Address" value={address} />}
            {identityOnFile && <InfoRow label="Identity" value={identityOnFile} verified />}
          </div>
        </div>

        {/*
          ── No correction entry point on this page, deliberately ────────────────
          The form is its own page and is reached from Services → "Name and date of birth".

          A row pointing at it used to sit here, on the argument that somebody opening Personal
          details BECAUSE their name is wrong should be able to report it from the page showing
          the problem. That argument lost: Personal details is where a customer READS their
          details, and a second route into a three-day review process made the page look like a
          place to edit them. One entry point, under Services, where the other requests live.
        */}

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
