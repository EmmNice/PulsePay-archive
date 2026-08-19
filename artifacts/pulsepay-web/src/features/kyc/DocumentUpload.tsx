import { useRef, useState } from "react";
import { Check, FileText, Loader2, Upload, X } from "lucide-react";

import {
  PSB_IMAGE_MAX_BASE64_CHARS,
  TIER2_COMPRESSION_LADDER,
  base64CharLength,
  decodedByteLength,
  scaledDimensions,
  withinProviderImageLimit,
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
 * `idCardBack`, `customerSignature` and `utilityBill` each `// base64`.
 *
 * ## The size limit is the provider's, and it is strict
 *
 * 9PSB: *"if you are using Base64 to pass the image, the character length should not
 * exceed 100,000 characters."* That is ~75 KB of image per field.
 *
 * This file previously encoded once, at 1600px and quality 0.72, which yields roughly
 * 200–500 KB for a document photo — three to seven times over. A single fixed quality
 * cannot bound the output size at all, because the byte count depends on the image
 * content, not just the setting. So the encode now steps down the shared ladder and
 * measures the real character count after each attempt, stopping at the first that
 * fits.
 *
 * The `data:` URL prefix is stripped deliberately: the mobile client sends raw
 * base64 (that is what expo-image-picker returns), and the provider must receive
 * the same shape from both clients. Leaving `data:image/jpeg;base64,` on the front
 * would be a difference that only shows up as a provider rejection.
 */

async function fileToCapturedImage(file: File): Promise<CapturedImage> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read that file"));
    reader.readAsDataURL(file);
  });

  // PDFs cannot go through a canvas, so there is no way to shrink one here. 9PSB
  // wants images for these fields anyway, and the file input does not offer PDF —
  // this stays only so a PDF arriving by some other route fails with a clear
  // message rather than being sent and rejected by the provider.
  if (file.type === "application/pdf") {
    const base64 = dataUrl.replace(/^data:[^;]+;base64,/, "");
    if (!withinProviderImageLimit(base64)) {
      throw new Error(
        "PDFs cannot be compressed here. Please upload a photo of the document instead.",
      );
    }
    return { uri: dataUrl, base64, bytes: decodedByteLength(base64) };
  }

  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("That file is not a readable image"));
    img.src = dataUrl;
  });

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not process that image");

  /*
   * Encode, measure, step down. `toDataURL` is synchronous and each rung is a fresh
   * draw from the original element, so quality loss never compounds across attempts.
   */
  let smallest: CapturedImage | null = null;

  for (const step of TIER2_COMPRESSION_LADDER) {
    const { width, height } = scaledDimensions(image.width, image.height, step.maxEdge);
    canvas.width = width;
    canvas.height = height;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);

    const encoded = canvas.toDataURL("image/jpeg", step.quality);
    const base64 = encoded.replace(/^data:[^;]+;base64,/, "");
    const candidate: CapturedImage = {
      uri: encoded,
      base64,
      bytes: decodedByteLength(base64),
    };

    if (withinProviderImageLimit(base64)) return candidate;
    // Keep the smallest so the error can report how close we got.
    smallest = candidate;
  }

  throw new Error(
    // Shown to the customer, so the provider is described by its role rather than
    // named. The comments above keep saying 9PSB — that is for us, not them.
    `This image is too detailed to fit our banking partner's ${PSB_IMAGE_MAX_BASE64_CHARS.toLocaleString()}-character limit ` +
      `(smallest we reached: ${base64CharLength(smallest?.base64 ?? "").toLocaleString()}). ` +
      `Please retake it more closely cropped, against a plainer background.`,
  );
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
      /*
       * No size guard here any more. `fileToCapturedImage` either returns an image
       * within 9PSB's character limit or throws saying why, so a second check could
       * never fire — and the previous one compared decoded bytes against a ceiling
       * that was itself 21x the provider's real limit, which is how oversized
       * images reached the provider in the first place.
       */
      onChange(await fileToCapturedImage(file));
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
