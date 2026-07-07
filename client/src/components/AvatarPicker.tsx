import { useState } from "react";
import { Camera, Check, X } from "lucide-react";

// 24 diverse, professional avatars using DiceBear Avataaars (browser-renderable SVG seeds)
// Each seed produces a unique illustrated avatar — no external dependency, just URL
const AVATAR_SEEDS = [
  "Felix","Zara","Marcus","Aisha","Kwame","Nina","Chidi","Amara",
  "Tunde","Fatima","Emeka","Ngozi","Seun","Kemi","Bolu","Ife",
  "Adaeze","Uche","Tobi","Sade","Yemi","Lola","Femi","Dayo",
];

function avatarUrl(seed: string) {
  return `https://api.dicebear.com/9.x/avataaars/svg?seed=${encodeURIComponent(seed)}&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf&radius=50`;
}

interface AvatarPickerProps {
  currentUrl?: string | null;
  onSelectAvatar: (url: string) => void;
  onSelectFile: (file: File) => void;
  uploading?: boolean;
}

export function AvatarPicker({ currentUrl, onSelectAvatar, onSelectFile, uploading }: AvatarPickerProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"avatars" | "upload">("avatars");

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="absolute -bottom-1.5 -right-1.5 w-8 h-8 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-md hover:scale-105 transition-transform border-2 border-background"
        aria-label="Change photo"
      >
        <Camera className="w-3.5 h-3.5" />
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-sm" onClick={() => setOpen(false)}>
      <div className="w-full max-w-md bg-card rounded-t-3xl border-t border-border/60 shadow-2xl pb-8"
        onClick={e => e.stopPropagation()}>

        {/* Handle */}
        <div className="flex justify-center pt-3 pb-4">
          <div className="w-10 h-1 rounded-full bg-border/60" />
        </div>

        {/* Header */}
        <div className="flex items-center justify-between px-5 mb-4">
          <h3 className="text-base font-bold text-foreground">Choose Profile Photo</h3>
          <button onClick={() => setOpen(false)} className="w-8 h-8 rounded-full bg-muted flex items-center justify-center hover:bg-muted/80">
            <X className="w-4 h-4 text-muted-foreground" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 mx-5 mb-5 p-1 bg-muted rounded-xl">
          {(["avatars", "upload"] as const).map(t => (
            <button key={t} type="button"
              onClick={() => setTab(t)}
              className={`flex-1 py-2 rounded-lg text-sm font-semibold transition-all ${
                tab === t ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"
              }`}>
              {t === "avatars" ? "Avatars" : "Upload Photo"}
            </button>
          ))}
        </div>

        {tab === "avatars" ? (
          <div className="px-5">
            <p className="text-xs text-muted-foreground mb-3">Pick an illustrated avatar</p>
            <div className="grid grid-cols-6 gap-3">
              {AVATAR_SEEDS.map(seed => {
                const url = avatarUrl(seed);
                const isSelected = currentUrl === url;
                return (
                  <button key={seed} type="button"
                    onClick={() => { onSelectAvatar(url); setOpen(false); }}
                    className={`relative rounded-full overflow-hidden w-12 h-12 mx-auto ring-2 transition-all active:scale-95 ${
                      isSelected ? "ring-primary ring-offset-2 ring-offset-card" : "ring-transparent hover:ring-border"
                    }`}>
                    <img src={url} alt={seed} className="w-full h-full object-cover" loading="lazy" />
                    {isSelected && (
                      <div className="absolute inset-0 bg-primary/30 flex items-center justify-center">
                        <Check className="w-4 h-4 text-white" />
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="px-5">
            <p className="text-xs text-muted-foreground mb-4">Upload your own photo (JPG, PNG, max 5MB)</p>
            <label className="flex flex-col items-center justify-center w-full h-32 rounded-2xl border-2 border-dashed border-border/60 cursor-pointer hover:border-primary/50 hover:bg-muted/40 transition-all">
              {uploading ? (
                <div className="flex flex-col items-center gap-2">
                  <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
                  <p className="text-xs text-muted-foreground">Uploading...</p>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <Camera className="w-8 h-8 text-muted-foreground" />
                  <p className="text-sm font-medium text-foreground">Tap to choose photo</p>
                  <p className="text-xs text-muted-foreground">JPG, PNG, WebP up to 5MB</p>
                </div>
              )}
              <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden"
                onChange={e => { const f = e.target.files?.[0]; if (f) { onSelectFile(f); setOpen(false); } }} />
            </label>
          </div>
        )}
      </div>
    </div>
  );
}
