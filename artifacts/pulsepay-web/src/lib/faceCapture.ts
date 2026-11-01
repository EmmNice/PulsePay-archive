/**
 * Pure helpers for the face-capture page (`pages/FaceCapture.tsx`).
 *
 * The capture link is `/identity/face-capture#s=<sessionId>&c=<captureToken>[&r=app]`. The token is
 * in the fragment so it is never sent to any server or written to an access log; the page removes
 * it from the address bar as soon as it has read it.
 */

export interface CaptureFragment {
  sessionId: string;
  captureToken: string;
  /** "app": opened from the mobile app in the system browser — hand back via deep link. */
  returnTo: "app" | "web";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseCaptureFragment(hash: string): CaptureFragment | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const sessionId = params.get("s") ?? "";
  const captureToken = params.get("c") ?? "";
  if (!UUID_RE.test(sessionId) || captureToken.length < 32 || captureToken.length > 128) return null;
  return { sessionId, captureToken, returnTo: params.get("r") === "app" ? "app" : "web" };
}

/**
 * The provider SDK's result callback reports that a job was SUBMITTED, never whether it passed.
 * All we take from it is the job id, as a pointer for the server to look up. Shapes differ
 * between SDK versions, so look in the documented places only.
 */
export function extractJobId(result: unknown): string | null {
  const r = result as any;
  const candidates = [r?.data?.job_id, r?.data?.jobId, r?.job_id, r?.jobId, r?.result?.job_id];
  for (const c of candidates) {
    if (typeof c === "string" && /^job_[0-9a-z_]{4,64}$/i.test(c)) return c;
  }
  return null;
}

export function resultWasCancelled(result: unknown): boolean {
  const status = String((result as any)?.status ?? "").toLowerCase();
  return status === "cancelled" || status === "canceled";
}

/**
 * Deep link back into the mobile app. Carries only ids — no outcome the app could trust. Points at
 * the app's existing `face-enrollment` route, so if Android's router sees the link before the auth
 * session does, it lands on the screen that is already waiting for the result.
 */
export function buildAppReturnUrl(sessionId: string, jobId: string | null, cancelled: boolean): string {
  const q = new URLSearchParams({ session: sessionId });
  if (jobId) q.set("job", jobId);
  if (cancelled) q.set("cancelled", "1");
  return `pulsepay://face-enrollment?${q.toString()}`;
}

export const TERMINAL_SESSION_STATUSES = new Set(["PASSED", "FAILED", "REVIEW", "ERROR", "EXPIRED"]);

export function describeSessionStatus(status: string): { title: string; body: string; ok: boolean } {
  switch (status) {
    case "PASSED":
      return { title: "Face check complete", body: "Your face is linked to your verified PulsePay identity.", ok: true };
    case "FAILED":
      return {
        title: "We couldn't confirm it was you",
        body: "Make sure you're in good light, remove anything covering your face, and try again.",
        ok: false,
      };
    case "REVIEW":
      return { title: "Under review", body: "We need to take a closer look. We'll let you know.", ok: false };
    case "EXPIRED":
      return { title: "This link has expired", body: "Start again from PulsePay.", ok: false };
    case "ERROR":
      return { title: "Something went wrong", body: "Please try again shortly.", ok: false };
    default:
      return { title: "Checking…", body: "This usually takes a few seconds.", ok: false };
  }
}
