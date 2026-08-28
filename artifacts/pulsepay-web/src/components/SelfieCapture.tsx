/**
 * Selfie capture for facial verification.
 *
 * ## Why this exists
 *
 * The web app had no camera capture of any kind — no `getUserMedia`, no `<video>`, no
 * `capture` attribute. Facial verification needs one photo, taken now, so this is the
 * one component that takes it.
 *
 * ## Two paths, deliberately
 *
 * The live camera is preferred: a photo taken in front of the customer is at least a
 * photo taken now. But `getUserMedia` fails for entirely ordinary reasons — permission
 * refused, no camera, an in-app browser that does not implement it, an insecure origin
 * — and a verification screen that dead-ends because of any of those is a customer who
 * cannot get back into their account. So there is a file fallback, and it is offered
 * plainly rather than hidden.
 *
 * ## What this component does not claim
 *
 * It is not liveness detection. A file upload can be any image, and even the live
 * camera can be pointed at a photograph. The comparison and the decision belong to the
 * server and its biometric provider; this only supplies the image. Saying so here
 * matters, because a capture UI that looks like a security control invites the
 * assumption that it is one.
 *
 * The image never touches storage on the client: it lives in component state for the
 * duration of the screen and is handed to the caller as a base64 data URL.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, RefreshCw, Upload, X } from "lucide-react";

import { Button } from "@/components/ui/button";

/** Longest edge of the captured image, in pixels. */
const MAX_EDGE = 720;

/** JPEG quality. Enough for a face comparison, small enough to post. */
const JPEG_QUALITY = 0.85;

interface SelfieCaptureProps {
  /** Called with a base64 data URL when the customer confirms a photo. */
  onCapture: (dataUrl: string) => void;
  /** True while the caller is submitting, so the controls can be disabled. */
  submitting?: boolean;
  /** Label on the confirm button. */
  confirmLabel?: string;
  onCancel?: () => void;
}

/**
 * Draw a video frame (or an image) onto a canvas, scaled down, and return a JPEG.
 *
 * Downscaling here rather than server-side keeps the upload small — a raw phone camera
 * frame is several megabytes, and the server caps the decoded size.
 */
function toScaledJpeg(source: HTMLVideoElement | HTMLImageElement, width: number, height: number): string | null {
  const longest = Math.max(width, height);
  const scale = longest > MAX_EDGE ? MAX_EDGE / longest : 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", JPEG_QUALITY);
}

export function SelfieCapture({ onCapture, submitting, confirmLabel = "Use this photo", onCancel }: SelfieCaptureProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [cameraState, setCameraState] = useState<"starting" | "live" | "unavailable">("starting");
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Release the camera. Called on unmount and whenever a photo is taken. */
  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const startCamera = useCallback(async () => {
    setError(null);
    setCameraState("starting");
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraState("unavailable");
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      setCameraState("live");
    } catch {
      // Permission refused, no device, insecure origin, in-app browser — all land here
      // and all mean the same thing to the customer: use the fallback.
      setCameraState("unavailable");
    }
  }, []);

  useEffect(() => {
    void startCamera();
    return stopCamera;
  }, [startCamera, stopCamera]);

  const takePhoto = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      setError("The camera is not ready yet. Give it a moment and try again.");
      return;
    }
    const dataUrl = toScaledJpeg(video, video.videoWidth, video.videoHeight);
    if (!dataUrl) {
      setError("We could not capture that photo. Try uploading one instead.");
      return;
    }
    setPreview(dataUrl);
    stopCamera();
  };

  const handleFile = (file: File) => {
    setError(null);
    if (!file.type.startsWith("image/")) {
      setError("Choose an image file.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const dataUrl = toScaledJpeg(img, img.naturalWidth, img.naturalHeight) ?? String(reader.result);
        setPreview(dataUrl);
        stopCamera();
      };
      img.onerror = () => setError("We could not read that image. Try another one.");
      img.src = String(reader.result);
    };
    reader.onerror = () => setError("We could not read that file. Try another one.");
    reader.readAsDataURL(file);
  };

  const retake = () => {
    setPreview(null);
    void startCamera();
  };

  // ── Confirming a captured photo ──────────────────────────────────────────
  if (preview) {
    return (
      <div className="space-y-4">
        <div className="relative rounded-2xl overflow-hidden bg-raised aspect-[3/4] max-h-80 mx-auto">
          <img src={preview} alt="Your photo, ready to submit" className="w-full h-full object-cover" />
        </div>
        <p className="text-caption text-muted-foreground text-center">
          Make sure your whole face is visible and in focus.
        </p>
        <div className="space-y-2">
          <Button
            className="w-full rounded-xl h-12"
            disabled={submitting}
            onClick={() => onCapture(preview)}
            data-testid="button-selfie-confirm"
          >
            {submitting ? "Checking…" : confirmLabel}
          </Button>
          <Button
            variant="ghost"
            className="w-full rounded-xl gap-2"
            disabled={submitting}
            onClick={retake}
            data-testid="button-selfie-retake"
          >
            <RefreshCw className="w-4 h-4" />
            Take another
          </Button>
        </div>
      </div>
    );
  }

  // ── Capturing ────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">
      <div className="relative rounded-2xl overflow-hidden bg-raised aspect-[3/4] max-h-80 mx-auto flex items-center justify-center">
        {/* Mirrored, because an unmirrored self-view is disconcerting to line up. */}
        <video
          ref={videoRef}
          playsInline
          muted
          className={`w-full h-full object-cover scale-x-[-1] ${cameraState === "live" ? "" : "hidden"}`}
          data-testid="video-selfie-preview"
        />
        {cameraState === "starting" && (
          <p className="text-caption text-muted-foreground px-6 text-center" role="status">
            Starting your camera…
          </p>
        )}
        {cameraState === "unavailable" && (
          <div className="px-6 text-center space-y-2">
            <Camera className="w-8 h-8 text-muted-foreground mx-auto" />
            <p className="text-caption text-muted-foreground">
              We could not open your camera. You can upload a recent photo of yourself instead.
            </p>
          </div>
        )}
      </div>

      {error && (
        <p className="text-caption text-destructive text-center" role="alert">
          {error}
        </p>
      )}

      <div className="space-y-2">
        {cameraState === "live" && (
          <Button
            className="w-full rounded-xl h-12 gap-2"
            onClick={takePhoto}
            disabled={submitting}
            data-testid="button-selfie-take"
          >
            <Camera className="w-4 h-4" />
            Take photo
          </Button>
        )}

        {/*
          The fallback is always offered, not only when the camera fails. A customer
          whose camera opens but shows a black frame — which happens on some in-app
          browsers — would otherwise be stuck at a screen that looks like it works.
        */}
        <Button
          variant={cameraState === "live" ? "ghost" : "default"}
          className="w-full rounded-xl h-12 gap-2"
          disabled={submitting}
          onClick={() => fileInputRef.current?.click()}
          data-testid="button-selfie-upload"
        >
          <Upload className="w-4 h-4" />
          Upload a photo instead
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          /* Asks a phone for the front camera directly, and is ignored elsewhere. */
          capture="user"
          className="hidden"
          data-testid="input-selfie-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleFile(file);
            // Reset so choosing the same file twice still fires a change event.
            e.target.value = "";
          }}
        />

        {onCancel && (
          <Button
            variant="ghost"
            className="w-full rounded-xl gap-2"
            disabled={submitting}
            onClick={() => {
              stopCamera();
              onCancel();
            }}
            data-testid="button-selfie-cancel"
          >
            <X className="w-4 h-4" />
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
