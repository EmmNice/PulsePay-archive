import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Lock, ShieldAlert } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { useToast } from "@/hooks/use-toast";

/*
 * Emergency lock on the web (api-server/src/security/). The server answers for a duress-restricted
 * account exactly as for an ordinary one, so this card never shows a duress state.
 * Duress PIN set-up and the selfie recovery are in the mobile app, which has the camera.
 */
interface Protection {
  duressPin: { set: boolean };
  emergencyLock: { active: boolean; message: string | null };
}

export function EmergencyLockCard() {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const q = useQuery<Protection>({
    queryKey: ["/api/security/protection"],
    queryFn: async () => (await apiRequest("GET", "/api/security/protection")).json(),
    retry: 1,
  });
  const locked = !!q.data?.emergencyLock.active;

  const lock = async () => {
    if (!window.confirm("Lock your account now? Nothing will be able to leave it and you will be signed out on every device. Money can still be paid in.")) return;
    setBusy(true);
    try {
      await apiRequest("POST", "/api/security/emergency-lock", { confirm: true });
      window.location.href = "/login";
    } catch (e) {
      toast({ title: "Could not lock your account", description: toUserMessage(e), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-card" data-testid="card-emergency-lock">
      <div className="flex items-start gap-3.5">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
          {locked ? <Lock className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-body-strong text-foreground">Emergency lock</p>
          <p className="mt-0.5 text-label text-muted-foreground">
            {locked
              ? q.data?.emergencyLock.message
              : "Lost your phone or think someone is in your account? Lock it now. Money can still come in; nothing can leave until you recover the account in the PulsePay app."}
          </p>
          <p className="mt-1 text-label text-muted-foreground">
            Duress PIN: {q.data?.duressPin.set ? "on" : "off"}. Set it up in the PulsePay app under Settings → Security.
          </p>
          {!locked ? (
            <Button variant="destructive" size="sm" className="mt-3" onClick={lock} disabled={busy || q.isLoading} data-testid="button-emergency-lock">
              Lock my account
            </Button>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
