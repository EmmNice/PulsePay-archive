import { useRef, useState } from "react";
import { Check, FileText, Loader2, Upload, X } from "lucide-react";

import {
  TIER2_IMAGE_MAX_BYTES,
  decodedByteLength,
  type CapturedImage,
} from "@workspace/kyc-tier2";
import { cn } from "@/lib/utils";

/**
 * Upload one KYC document and hold it as base64.
 *
 * ## Why base64, and why downscaled
 *
 * 9PSB's `wallet_upgrade` (WaaS v3.1 §6a) takes the images inline as base64 —
 * `WalletUpgradeParams` in the api-server marks `userPhoto`, `idCardFront`,
 * `idCardBack`, `customerSignature` and `utilityBill` each `// base64`. Five of
 * them share ONE JSON request against a 12 MB body limit, and a photo straight off
 * a modern phone is 4–8 MB before base64 adds another third. So the file is drawn
 * through a canvas at a bounded edge length and re-encoded as JPEG first.
 *
 * The `data:` URL prefix is stripped deliberately: the mobile client sends raw
 * base64 (that is what expo-image-picker returns), and the provider must receive
 * the same shape from both clients. Leaving `data:image/jpeg;base64,` on the front
 * would be a difference that only shows up as a provider rejection.
 */

/** Longest edge, in pixels. Plenty to read an ID or a utility bill. */
const MAX_EDGE = 1600;
const JPEG_QUALITY = 0.72;

async function fileToCapturedImage(file: File): Promise<CapturedImage> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read that file"));
    reader.readAsDataURL(file);
  });

  // PDFs cannot go through a canvas. 9PSB wants images for these fields, so a PDF
  // is passed through untouched and the size guard below decides its fate.
  if (file.type === "application/pdf") {
    const base64 = dataUrl.replace(/^data:[^;]+;base64,/, "");
    return { uri: dataUrl, base64, bytes: decodedByteLength(base64) };
  }

  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("That file is not a readable image"));
    img.src = dataUrl;
  });

  const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not process that image");
  ctx.drawImage(image, 0, 0, width, height);

  const encoded = canvas.toDataURL("image/jpeg", JPEG_QUALITY);
  const base64 = encoded.replace(/^data:[^;]+;base64,/, "");
  return { uri: encoded, base64, bytes: decodedByteLength(base64) };
}

export function DocumentUpload({
  label,
  help,
  value,
  onChange,
  error,
}: {
  label: string;
  help: string;
  value?: CapturedImage;
  onChange: (image: CapturedImage | undefined) => void;
  error?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setLocalError(null);
    try {
      const captured = await fileToCapturedImage(file);
      if (captured.bytes > TIER2_IMAGE_MAX_BYTES) {
        setLocalError("That file is still too large. Please use a smaller image.");
        return;
      }
      onChange(captured);
    } catch (e: any) {
      setLocalError(e?.message ?? "Could not read that file");
    } finally {
      setBusy(false);
      // Allow re-picking the same filename.
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const shown = error ?? localError;

  return (
    <div
      className={cn(
        "rounded-xl border p-4 space-y-3 transition-colors",
        shown ? "border-destructive/60" : value ? "border-success/50" : "border-border/70",
      )}
      data-testid={`kyc-upload-${label.toLowerCase().replace(/[^a-z]+/g, "-")}`}
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-md",
            value ? "bg-success-surface text-success" : "bg-muted text-muted-foreground",
          )}
        >
          {value ? <Check className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-foreground">{label}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {value ? `Attached · ${Math.round(value.bytes / 1024)} KB` : help}
          </p>
        </div>
        {value && (
          <button
            type="button"
            onClick={() => onChange(undefined)}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            aria-label={`Remove ${label}`}
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {value && !value.uri.startsWith("data:application/pdf") && (
        <img
          src={value.uri}
          alt={`${label} preview`}
          className="h-40 w-full rounded-lg object-cover"
        />
      )}

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        className="flex w-full items-center justify-center gap-2 rounded-lg border border-border py-2.5 text-sm font-semibold transition-colors hover:bg-muted disabled:opacity-60"
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
        {busy ? "Processing…" : value ? "Replace" : "Choose file"}
      </button>

      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        onChange={(e) => void handleFile(e.target.files?.[0])}
      />

      {shown && (
        <p className="text-xs text-destructive" role="alert">
          {shown}
        </p>
      )}
    </div>
  );
}
