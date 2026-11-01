import { useEffect, useRef, useState } from "react";
import { Loader2, ShieldCheck } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import {
  buildAppReturnUrl,
  describeSessionStatus,
  extractJobId,
  parseCaptureFragment,
  resultWasCancelled,
  TERMINAL_SESSION_STATUSES,
  type CaptureFragment,
} from "@/lib/faceCapture";

/**
 * Face capture, hosted by Smile ID's Web SDK.
 *
 * Reached two ways:
 *   - from the mobile app, in the system browser (`r=app`) — no PulsePay session here, so the page
 *     authenticates with the single-use capture token and hands the job id back by deep link;
 *   - from the signed-in web app — the page reports the job id and shows the server's decision.
 *
 * Either way this page decides nothing. The SDK's callback only says a capture was submitted; the
 * result shown comes from the server, which got it from Smile ID directly.
 */

declare global {
  interface Window {
    SmileIdentity?: (config: Record<string, unknown>) => void;
  }
}

type Phase = "starting" | "capturing" | "checking" | "done" | "error" | "simulated";

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.SmileIdentity) return resolve();
    const el = document.createElement("script");
    el.src = src;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error("Could not load the camera check."));
    document.head.appendChild(el);
  });
}

export default function FaceCapture() {
  const [phase, setPhase] = useState<Phase>("starting");
  const [message, setMessage] = useState<string>("");
  const [status, setStatus] = useState<string>("");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const fragment = parseCaptureFragment(window.location.hash);
    // Take the token out of the address bar and history immediately.
    window.history.replaceState(null, "", window.location.pathname);
    if (!fragment) {
      setPhase("error");
      setMessage("This link is not valid. Start again from PulsePay.");
      return;
    }
    run(fragment).catch((err) => {
      setPhase("error");
      setMessage(String(err?.message ?? "Something went wrong."));
    });
  }, []);

  async function finishOnWeb(sessionId: string, jobId: string | null) {
    setPhase("checking");
    let view: any = await (await apiRequest("POST", `/api/identity/facial/sessions/${sessionId}/complete`, { jobId })).json();
    for (let i = 0; i < 40 && !TERMINAL_SESSION_STATUSES.has(view.status); i++) {
      await new Promise((r) => setTimeout(r, 3000));
      view = await (await apiRequest("GET", `/api/identity/facial/sessions/${sessionId}`)).json();
    }
    setStatus(view.status);
    setPhase("done");
  }

  async function run(fragment: CaptureFragment) {
    const cfgRes = await apiRequest("POST", "/api/identity/facial/capture/config", { captureToken: fragment.captureToken });
    const cfg = await cfgRes.json();
    const client = cfg.client;

    if (client.provider === "mock") {
      setPhase("simulated");
      return;
    }

    await loadScript(client.scriptUrl);
    if (!window.SmileIdentity) throw new Error("Could not start the camera check.");
    setPhase("capturing");

    window.SmileIdentity({
      token: cfg.providerToken,
      product: client.product,
      callback_url: client.callbackUrl,
      environment: client.environment,
      // Enhanced SmartSelfie active liveness; agent (assisted) capture stays off.
      use_strict_mode: client.strictMode !== false,
      allow_agent_mode: false,
      partner_details: {
        partner_id: client.partnerId,
        name: client.partnerName,
        logo_url: client.logoUrl,
        policy_url: client.policyUrl,
        theme_color: client.themeColor,
      },
      onResult: (result: unknown) => {
        const jobId = extractJobId(result);
        const cancelled = resultWasCancelled(result);
        if (fragment.returnTo === "app") {
          window.location.href = buildAppReturnUrl(fragment.sessionId, jobId, cancelled);
          return;
        }
        if (cancelled) {
          setPhase("error");
          setMessage("You closed the camera check. Start again when you're ready.");
          return;
        }
        finishOnWeb(fragment.sessionId, jobId).catch(() => {
          setPhase("error");
          setMessage("We couldn't get the result. Check your security settings in a moment.");
        });
      },
    });
  }

  const described = describeSessionStatus(status);

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 p-6 text-center">
      <ShieldCheck className="h-10 w-10 text-primary" />
      {phase === "starting" && (
        <>
          <Loader2 className="h-6 w-6 animate-spin" />
          <p>Preparing your camera check…</p>
        </>
      )}
      {phase === "capturing" && <p>Follow the on-screen steps. Keep your face in the frame.</p>}
      {phase === "checking" && (
        <>
          <Loader2 className="h-6 w-6 animate-spin" />
          <p>Checking…</p>
        </>
      )}
      {phase === "done" && (
        <>
          <h1 className="text-xl font-semibold">{described.title}</h1>
          <p className="text-muted-foreground">{described.body}</p>
          <a className="text-primary underline" href="/security-center">Back to Security</a>
        </>
      )}
      {phase === "simulated" && (
        <p className="text-muted-foreground">
          Simulated provider. There is no camera step in this environment, and nothing here is a real biometric check.
        </p>
      )}
      {phase === "error" && <p className="text-destructive">{message}</p>}
    </main>
  );
}
