import { useEffect, useRef, useState } from "react";
import { Loader2, ScanFace } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { API_BASE } from "@/lib/apiBase";
import { setIdentityCheckHandler, type IdentityChallenge } from "@/lib/identityCheck";

type Phase = "intro" | "waiting" | "failed" | "final";

interface Pending {
  challenge: IdentityChallenge;
  resolve: (challengeId: string | null) => void;
}

const POLL_MS = 3000;
const POLL_LIMIT = 100; // about five minutes

async function post(path: string): Promise<{ status: number; body: any }> {
  const r = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    credentials: "include",
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

/**
 * The quick face check, opened automatically by `apiRequest` when the server answers 428
 * IDENTITY_VERIFICATION_REQUIRED. The customer never opens it themselves. bytID's camera page runs in
 * a new tab; this dialog asks the server for the result (it never decides one) and, on a pass, hands
 * the challenge back so the original request is re-sent once.
 */
export function IdentityCheckDialog() {
  const [pending, setPending] = useState<Pending | null>(null);
  const [phase, setPhase] = useState<Phase>("intro");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pendingRef = useRef<Pending | null>(null);
  const pollRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollRef.current !== null) window.clearTimeout(pollRef.current);
    pollRef.current = null;
  };

  useEffect(
    () =>
      setIdentityCheckHandler(
        (challenge) =>
          new Promise<string | null>((resolve) => {
            const p = { challenge, resolve };
            pendingRef.current = p;
            setPending(p);
            setPhase("intro");
            setMessage("");
            setBusy(false);
          }),
      ),
    [],
  );
  useEffect(() => stopPolling, []);

  function finish(id: string | null) {
    stopPolling();
    const p = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    setBusy(false);
    p?.resolve(id);
  }

  const base = (id: string) => `/api/identity/verification/${encodeURIComponent(id)}`;

  async function confirmOnce(id: string, tries: number) {
    if (pendingRef.current?.challenge.challengeId !== id) return;
    const r = await post(`${base(id)}/confirm`).catch(() => ({ status: 0, body: {} }));
    if (r.status === 200 && r.body.outcome === "PASSED") { finish(id); return; }
    if (r.status === 401) {
      setMessage(String(r.body.message ?? "We couldn't confirm it was you."));
      setPhase(r.body.code === "FACE_CHECK_FAILED" ? "failed" : "final");
      setBusy(false);
      return;
    }
    if (r.status === 202 || r.status === 0) {
      if (tries >= POLL_LIMIT) { setMessage("We didn't get a result. You can try again."); setPhase("failed"); return; }
      pollRef.current = window.setTimeout(() => void confirmOnce(id, tries + 1), POLL_MS);
      return;
    }
    setMessage(String(r.body.message ?? "This check has finished. Please try again."));
    setPhase("final");
  }

  async function start() {
    const p = pendingRef.current;
    if (!p) return;
    // Opened inside the click so the browser doesn't block it; pointed at bytID once we have the link.
    const tab = window.open("about:blank", "_blank");
    setBusy(true);
    setMessage("");
    const r = await post(`${base(p.challenge.challengeId)}/start`).catch(() => ({ status: 0, body: {} }));
    if (r.status !== 201 || typeof r.body.url !== "string") {
      tab?.close();
      setMessage(String(r.body.message ?? "The face check isn't available right now. Please try again shortly."));
      setPhase("final");
      setBusy(false);
      return;
    }
    if (tab) tab.location.href = r.body.url;
    else window.open(r.body.url, "_blank");
    setPhase("waiting");
    stopPolling();
    pollRef.current = window.setTimeout(() => void confirmOnce(p.challenge.challengeId, 0), POLL_MS);
  }

  const open = pending !== null;
  const why = pending?.challenge.message ?? "We need a quick face check to keep your account safe.";

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) finish(null); }}>
      <DialogContent className="max-w-sm" data-testid="dialog-identity-check">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ScanFace className="h-5 w-5 text-primary" /> Quick face check
          </DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-2 text-sm">
              {phase === "intro" && (
                <>
                  <p className="text-foreground">{why}</p>
                  <p>We'll compare a live selfie with your BVN/NIN photo. It opens in a new tab.</p>
                </>
              )}
              {phase === "waiting" && (
                <p className="flex items-center gap-2 text-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Finish the selfie in the new tab. We'll continue by ourselves.
                </p>
              )}
              {(phase === "failed" || phase === "final") && (
                <p className="text-destructive" data-testid="text-identity-check-error">{message}</p>
              )}
            </div>
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => finish(null)}>
            {phase === "final" ? "Close" : "Not now"}
          </Button>
          {(phase === "intro" || phase === "failed") && (
            <Button type="button" size="sm" disabled={busy} onClick={() => void start()} data-testid="button-identity-check-start">
              {phase === "failed" ? "Try again" : "Start face check"}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
