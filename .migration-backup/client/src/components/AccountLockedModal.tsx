import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ShieldAlert, Clock, MessageCircle } from "lucide-react";
import { useLocation } from "wouter";

interface AccountLockedModalProps {
  open: boolean;
  onClose: () => void;
  lockedUntil?: string | null;
  isManuallyLocked?: boolean;
}

export function AccountLockedModal({ open, onClose, lockedUntil, isManuallyLocked }: AccountLockedModalProps) {
  const [, navigate] = useLocation();

  const formatUnlockTime = () => {
    if (isManuallyLocked) return "until an admin manually unlocks it";
    if (!lockedUntil) return "for the next 24 hours";
    const dt = new Date(lockedUntil);
    const now = new Date();
    const diffMs = dt.getTime() - now.getTime();
    if (diffMs <= 0) return "— the lock may have expired, please try again";
    const hours = Math.floor(diffMs / 3_600_000);
    const mins = Math.floor((diffMs % 3_600_000) / 60_000);
    if (hours > 0) return `for approximately ${hours}h ${mins}m`;
    return `for approximately ${mins} more minute${mins !== 1 ? "s" : ""}`;
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-sm mx-auto rounded-3xl border-0 shadow-2xl p-0 overflow-hidden">
        {/* Red header */}
        <div className="bg-gradient-to-br from-red-500 to-red-700 px-6 pt-8 pb-10 text-white text-center">
          <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <ShieldAlert className="w-9 h-9" />
          </div>
          <DialogHeader>
            <DialogTitle className="text-white text-xl font-bold text-center">
              Account Temporarily Locked
            </DialogTitle>
          </DialogHeader>
          <p className="text-red-100 text-sm mt-2">
            For your security
          </p>
        </div>

        <div className="px-6 py-6 space-y-5 -mt-4 bg-card rounded-t-3xl">
          <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-2xl p-4 flex gap-3">
            <Clock className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-sm text-amber-800 dark:text-amber-300">
                All transactions blocked
              </p>
              <p className="text-sm text-amber-700 dark:text-amber-400 mt-1">
                Your account has been locked {formatUnlockTime()} due to multiple incorrect Transfer PIN attempts.
              </p>
            </div>
          </div>

          <div className="space-y-2 text-sm text-muted-foreground">
            <p>While locked, you <strong className="text-foreground">cannot</strong>:</p>
            <ul className="list-disc list-inside space-y-1 ml-1">
              <li>Send transfers or pay bills</li>
              <li>Buy airtime, data, or recharge</li>
              <li>Use your virtual card for payments</li>
            </ul>
            <p className="mt-2">You <strong className="text-foreground">can</strong> still view your balance, history, and use Pulse Vault.</p>
          </div>

          <div className="space-y-3">
            <Button
              className="w-full rounded-xl h-12 gap-2"
              onClick={() => { onClose(); navigate("/support"); }}
              data-testid="button-locked-contact-support"
            >
              <MessageCircle className="w-4 h-4" />
              Contact Support to Unlock
            </Button>
            <Button
              variant="ghost"
              className="w-full rounded-xl"
              onClick={onClose}
              data-testid="button-locked-dismiss"
            >
              Dismiss
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
