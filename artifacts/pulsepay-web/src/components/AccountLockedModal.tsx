/**
 * Shown when the server refuses a debit with ACCOUNT_LOCKED.
 *
 * ## Why the copy changed
 *
 * This said "Account Temporarily Locked", "All transactions blocked", and offered
 * "Contact Support to Unlock" as the primary action. All three were wrong about what
 * the restriction actually is.
 *
 * The restriction is `users.accountLockedUntil`, set after four incorrect transaction
 * PINs. Nothing in the sign-in path reads it — a customer in this state can log in,
 * see their balance, read their statements and use the app normally. The only thing
 * it stops is money leaving. And it lifts by itself after 24 hours; support cannot
 * meaningfully speed that up.
 *
 * So a customer who hit it was told they were shut out of their account and directed
 * to raise a ticket for something that would resolve on its own. The wording generated
 * the support contact, not the restriction.
 *
 * It now says what is paused, what still works, and when it ends. Support is still
 * reachable, as a secondary action, because a customer who did not make those attempts
 * needs to tell someone.
 */
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ShieldAlert, Clock, MessageCircle } from "lucide-react";
import { useLocation } from "wouter";

interface AccountLockedModalProps {
  open: boolean;
  onClose: () => void;
  /**
   * When the restriction lifts. The server sends this as both `lockedUntil` and
   * `transfersRestrictedUntil`; either satisfies this prop.
   */
  lockedUntil?: string | null;
  isManuallyLocked?: boolean;
}

export function AccountLockedModal({ open, onClose, lockedUntil, isManuallyLocked }: AccountLockedModalProps) {
  const [, navigate] = useLocation();

  const formatUnlockTime = () => {
    if (isManuallyLocked) return "until an administrator lifts it";
    if (!lockedUntil) return "for the next 24 hours";
    const dt = new Date(lockedUntil);
    const now = new Date();
    const diffMs = dt.getTime() - now.getTime();
    if (diffMs <= 0) return "— this may have just expired, please try again";
    const hours = Math.floor(diffMs / 3_600_000);
    const mins = Math.floor((diffMs % 3_600_000) / 60_000);
    if (hours > 0) return `for about ${hours}h ${mins}m`;
    return `for about ${mins} more minute${mins !== 1 ? "s" : ""}`;
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-sm mx-auto rounded-3xl border-0 shadow-2xl p-0 overflow-hidden">
        {/*
          Warning rather than destructive. Nothing has failed and nothing is lost — a
          protective pause is not an error, and colouring it the same as one is what
          made this read as "your account is gone".
        */}
        <div className="bg-warning px-6 pt-8 pb-10 text-warning-foreground text-center">
          <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <ShieldAlert className="w-9 h-9" />
          </div>
          <DialogHeader>
            <DialogTitle className="text-warning-foreground text-xl font-bold text-center">
              Transfers Paused
            </DialogTitle>
          </DialogHeader>
          <p className="text-warning-foreground/80 text-sm mt-2">
            Your account is still open
          </p>
        </div>

        <div className="px-6 py-6 space-y-5 -mt-4 bg-card rounded-t-3xl">
          <div className="bg-warning-surface border border-warning/30 rounded-2xl p-4 flex gap-3">
            <Clock className="w-5 h-5 text-warning shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-sm text-warning">
                {isManuallyLocked ? "Money out is restricted" : "Money out is paused"}
              </p>
              <p className="text-sm text-warning/80 mt-1">
                {isManuallyLocked
                  ? "Outgoing transactions are restricted on this account."
                  : `After several incorrect PIN attempts, outgoing payments are paused ${formatUnlockTime()}.`}
              </p>
            </div>
          </div>

          <div className="space-y-2 text-sm text-muted-foreground">
            <p>
              You <strong className="text-foreground">can</strong> still:
            </p>
            <ul className="list-disc list-inside space-y-1 ml-1">
              <li>Sign in and use the app</li>
              <li>Check your balance and transaction history</li>
              <li>Receive money into your account</li>
            </ul>
            <p className="mt-3">
              You <strong className="text-foreground">cannot</strong> send transfers, pay bills or buy airtime until
              this lifts.
            </p>
          </div>

          <div className="space-y-3">
            {/*
              Dismiss is the primary action, because for the overwhelming majority of
              customers the correct thing to do is wait — and a prominent support button
              tells them otherwise.
            */}
            <Button className="w-full rounded-xl h-12" onClick={onClose} data-testid="button-locked-dismiss">
              Got it
            </Button>
            <Button
              variant="ghost"
              className="w-full rounded-xl gap-2"
              onClick={() => {
                onClose();
                navigate("/support");
              }}
              data-testid="button-locked-contact-support"
            >
              <MessageCircle className="w-4 h-4" />
              This wasn't me — contact support
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
