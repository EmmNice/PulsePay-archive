import { useEffect, useRef, useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import { ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { apiRequest } from "@/lib/queryClient";
import { setStepUpHandler, type StepUpChallenge } from "@/lib/stepUp";

type Phase = "staff-id" | "passkey" | "code";

interface Pending {
  challenge: StepUpChallenge;
  resolve: (token: string | null) => void;
}

/**
 * Asks the signed-in staff member to confirm their Staff ID and then their passkey (or a code sent
 * to their staff email) before a sensitive console action goes through. Mounted once in AdminApp;
 * `apiRequest` opens it whenever the server answers 428 STEP_UP_REQUIRED.
 */
export function StepUpDialog() {
  const [pending, setPending] = useState<Pending | null>(null);
  const [phase, setPhase] = useState<Phase>("staff-id");
  const [staffId, setStaffId] = useState("");
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [devCode, setDevCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pendingRef = useRef<Pending | null>(null);

  useEffect(
    () =>
      setStepUpHandler(
        (challenge) =>
          new Promise<string | null>((resolve) => {
            const p = { challenge, resolve };
            pendingRef.current = p;
            setPending(p);
            setPhase("staff-id");
            setStaffId("");
            setCode("");
            setSentTo("");
            setDevCode(null);
            setError("");
          }),
      ),
    [],
  );

  function finish(token: string | null) {
    const p = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    setBusy(false);
    p?.resolve(token);
  }

  async function verify(body: Record<string, unknown>) {
    const r = await apiRequest("POST", "/api/staff/step-up/verify", {
      target: pending!.challenge.target,
      staffId,
      ...body,
    });
    const data = await r.json();
    finish(String(data.token));
  }

  async function onContinue() {
    if (!pending) return;
    setBusy(true);
    setError("");
    try {
      const r = await apiRequest("POST", "/api/staff/step-up/options", {
        target: pending.challenge.target,
        staffId,
      });
      const data = await r.json();
      if (data.factor === "passkey") {
        setPhase("passkey");
        let passkeyResponse;
        try {
          passkeyResponse = await startAuthentication({ optionsJSON: data.options });
        } catch (err: any) {
          setError(
            err?.name === "NotAllowedError"
              ? "The passkey request was cancelled or timed out. Try again."
              : err?.message || "Your passkey could not be used.",
          );
          setBusy(false);
          return;
        }
        await verify({ passkeyResponse });
        return;
      }
      setPhase("code");
      setSentTo(String(data.sentTo ?? "your staff email"));
      setDevCode(data.devCode ? String(data.devCode) : null);
      setBusy(false);
    } catch (err: any) {
      setError(err?.message || "Could not start the confirmation.");
      setBusy(false);
    }
  }

  async function onConfirmCode() {
    setBusy(true);
    setError("");
    try {
      await verify({ code });
    } catch (err: any) {
      setError(err?.message || "That code could not be verified.");
      setBusy(false);
    }
  }

  const open = pending !== null;
  const staffIdOk = /^\s*pp\s*\d{3,}\s*$/i.test(staffId);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !busy) finish(null); }}>
      <DialogContent className="max-w-sm" data-testid="dialog-step-up">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" /> Confirm it's you
          </DialogTitle>
          <DialogDescription>
            <span className="block font-medium text-foreground">{pending?.challenge.actionLabel}</span>
            <span className="block mt-1">
              This action is recorded against your name and Staff ID.
            </span>
          </DialogDescription>
        </DialogHeader>

        {phase !== "code" ? (
          <form
            className="space-y-3"
            onSubmit={(e) => { e.preventDefault(); if (staffIdOk && !busy) onContinue(); }}
          >
            <label className="text-xs font-medium text-muted-foreground" htmlFor="step-up-staff-id">
              Your Staff ID
            </label>
            <Input
              id="step-up-staff-id"
              autoFocus
              autoComplete="off"
              placeholder="PP0000"
              value={staffId}
              onChange={(e) => setStaffId(e.target.value.toUpperCase())}
              data-testid="input-step-up-staff-id"
            />
            {phase === "passkey" && busy && (
              <p className="text-xs text-muted-foreground">Use your passkey or security key to continue…</p>
            )}
            {error && <p className="text-xs text-destructive" data-testid="text-step-up-error">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => finish(null)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!staffIdOk || busy} data-testid="button-step-up-continue">
                {busy ? "Checking…" : "Continue"}
              </Button>
            </div>
          </form>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => { e.preventDefault(); if (/^\d{6}$/.test(code) && !busy) onConfirmCode(); }}
          >
            <p className="text-xs text-muted-foreground">
              We emailed a 6-digit code to {sentTo}. It expires in 5 minutes.
            </p>
            {devCode && (
              <p className="text-xs text-warning" data-testid="text-step-up-dev-code">
                Test environment, email not configured. Code: {devCode}
              </p>
            )}
            <Input
              autoFocus
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              data-testid="input-step-up-code"
            />
            {error && <p className="text-xs text-destructive" data-testid="text-step-up-error">{error}</p>}
            <div className="flex justify-between gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onContinue}>
                Send a new code
              </Button>
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => finish(null)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={!/^\d{6}$/.test(code) || busy} data-testid="button-step-up-confirm">
                  {busy ? "Checking…" : "Confirm"}
                </Button>
              </div>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
