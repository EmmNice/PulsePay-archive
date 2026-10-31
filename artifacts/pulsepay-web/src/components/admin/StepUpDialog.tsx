import { useEffect, useRef, useState } from "react";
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

interface Pending {
  challenge: StepUpChallenge;
  resolve: (token: string | null) => void;
}

/**
 * Asks the signed-in staff member to type their Staff ID before a sensitive console action goes
 * through. No email and no code. Mounted once in AdminApp; `apiRequest` opens it whenever the
 * server answers 428 STEP_UP_REQUIRED, then retries the action once.
 */
export function StepUpDialog() {
  const [pending, setPending] = useState<Pending | null>(null);
  const [staffId, setStaffId] = useState("");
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
            setStaffId("");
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

  async function onConfirm() {
    if (!pending) return;
    setBusy(true);
    setError("");
    try {
      const r = await apiRequest("POST", "/api/staff/step-up/verify", {
        target: pending.challenge.target,
        staffId,
      });
      const data = await r.json();
      finish(String(data.token));
    } catch (err: any) {
      setError(err?.message || "That Staff ID could not be confirmed.");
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
            <span className="block mt-1">This action is recorded against your name and Staff ID.</span>
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => { e.preventDefault(); if (staffIdOk && !busy) void onConfirm(); }}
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
          {error && <p className="text-xs text-destructive" data-testid="text-step-up-error">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => finish(null)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!staffIdOk || busy} data-testid="button-step-up-confirm">
              {busy ? "Checking…" : "Confirm"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
