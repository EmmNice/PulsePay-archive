import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, IdCard, Trash2 } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";

interface StaffMe {
  staff: {
    id: string;
    staffId: string;
    email: string;
    fullName: string;
    department: string;
    status: string;
    roles: string[];
    photoUrl?: string | null;
  } | null;
  authority: { roles: string[]; permissions: string[] };
}

/** Resize to a 256px square JPEG in the browser, so the upload is small. */
/**
 * Read the file as a data: URL. The console's Content-Security-Policy allows data: images but not
 * blob:, so an object URL is refused and every photo looked unreadable.
 */
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.readAsDataURL(file);
  });
}

async function toSquareJpeg(file: File, size = 256): Promise<string> {
  if (file.type && !file.type.startsWith("image/")) throw new Error("Choose a photo (JPG or PNG).");
  if (/heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(file.name)) {
    throw new Error("iPhone HEIC photos can't be read by the browser. Choose a JPG or PNG instead.");
  }
  const url = await readAsDataUrl(file);
  {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("That file is not an image we can read."));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Your browser cannot resize images.");
    ctx.drawImage(
      img,
      (img.naturalWidth - side) / 2,
      (img.naturalHeight - side) / 2,
      side,
      side,
      0,
      0,
      size,
      size,
    );
    return canvas.toDataURL("image/jpeg", 0.85);
  }
}

/** The photo customers see when this staff member answers them in support chat. */
function StaffPhoto({ name, photoUrl }: { name: string; photoUrl: string | null }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const dataUrl = await toSquareJpeg(file);
      await apiRequest("PUT", "/api/staff/me/photo", { dataUrl });
      await qc.invalidateQueries({ queryKey: ["/api/staff/me"] });
    } catch (e: any) {
      setError(e?.message ?? "Could not upload that photo.");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await apiRequest("DELETE", "/api/staff/me/photo");
      await qc.invalidateQueries({ queryKey: ["/api/staff/me"] });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center gap-4" data-testid="admin-staff-photo">
      {photoUrl ? (
        <img src={photoUrl} alt="" className="w-16 h-16 rounded-full object-cover border border-border/60" />
      ) : (
        <span className="w-16 h-16 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-lg font-bold">
          {initials || "?"}
        </span>
      )}
      <div className="space-y-1.5">
        <p className="text-xs text-muted-foreground">Customers see this photo when you reply in support chat.</p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => input.current?.click()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary text-primary-foreground px-3 py-1.5 text-xs font-semibold disabled:opacity-60"
            data-testid="button-staff-photo-upload"
          >
            <Camera className="w-3.5 h-3.5" /> {busy ? "Saving…" : photoUrl ? "Change photo" : "Add photo"}
          </button>
          {photoUrl ? (
            <button
              type="button"
              onClick={remove}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold disabled:opacity-60"
            >
              <Trash2 className="w-3.5 h-3.5" /> Remove
            </button>
          ) : null}
        </div>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(e) => void upload(e.target.files?.[0])}
        />
      </div>
    </div>
  );
}

function titleCase(v: string): string {
  return v.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

export function MyStaffProfile({ active }: { active: boolean }) {
  const { data, isLoading } = useQuery<StaffMe>({
    queryKey: ["/api/staff/me"],
    queryFn: async () => (await apiRequest("GET", "/api/staff/me")).json(),
    enabled: active,
    staleTime: 60_000,
  });

  if (!active) return null;

  const staff = data?.staff;
  const roles = staff?.roles ?? data?.authority?.roles ?? [];

  return (
    <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4" data-testid="admin-staff-profile-card">
      <div>
        <h3 className="text-sm font-bold flex items-center gap-2">
          <IdCard className="w-4 h-4" /> Profile / Account
        </h3>
        <p className="text-xs text-muted-foreground mt-1">
          Your staff identity. Name, department and roles are set by a super administrator (on Admin
          Members) — this is where every audit entry you create resolves to.
        </p>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : !staff ? (
        <p className="text-sm text-muted-foreground" data-testid="text-my-staff-none">
          Your staff profile could not be loaded.
        </p>
      ) : (
        <>
        <StaffPhoto name={staff.fullName} photoUrl={staff.photoUrl ?? null} />
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">Name</dt>
            <dd className="font-semibold" data-testid="text-my-staff-name">{staff.fullName}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Staff ID</dt>
            <dd className="font-mono font-semibold" data-testid="text-my-staff-id">{staff.staffId}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Corporate email</dt>
            <dd className="font-medium break-all" data-testid="text-my-staff-email">{staff.email}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Department</dt>
            <dd className="font-medium">
              {staff.department && staff.department !== "UNASSIGNED" ? titleCase(staff.department) : "Not set"}
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-xs text-muted-foreground mb-1">Roles</dt>
            <dd className="flex flex-wrap gap-1.5" data-testid="text-my-staff-roles">
              {roles.length === 0 ? (
                <span className="text-muted-foreground text-xs">No roles</span>
              ) : (
                roles.map((r) => (
                  <span key={r} className="text-micro font-semibold px-2 py-0.5 rounded bg-primary/10 text-primary">
                    {titleCase(r)}
                  </span>
                ))
              )}
            </dd>
          </div>
        </dl>
        </>
      )}
    </div>
  );
}
