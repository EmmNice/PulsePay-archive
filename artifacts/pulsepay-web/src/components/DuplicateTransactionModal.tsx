import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AlertTriangle } from "lucide-react";

interface DuplicateTransactionModalProps {
  open: boolean;
  onClose: () => void;
  onViewHistory: () => void;
}

export function DuplicateTransactionModal({
  open,
  onClose,
  onViewHistory,
}: DuplicateTransactionModalProps) {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-sm mx-auto rounded-3xl border-0 shadow-2xl p-0 overflow-hidden" data-testid="modal-duplicate-transaction">
        {/* Premium colored header */}
        <div className="bg-warning px-6 pt-8 pb-10 text-warning-foreground text-center">
          <div className="w-16 h-16 bg-warning-foreground/20 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <AlertTriangle className="w-9 h-9" />
          </div>
          <DialogHeader>
            <DialogTitle className="text-warning-foreground text-xl font-bold text-center">
              Duplicate Transaction Detected
            </DialogTitle>
          </DialogHeader>
          <p className="text-warning-foreground/80 text-sm mt-1">This looks like a repeated payment</p>
        </div>

        {/* Body */}
        <div className="px-6 py-6 space-y-5 -mt-4 bg-card rounded-t-3xl">
          <DialogDescription className="text-sm leading-relaxed text-center text-muted-foreground">
            An <strong>identical transaction</strong> was detected within the last{" "}
            <strong>2 minutes</strong> &mdash; same amount, same recipient.
          </DialogDescription>

          <div className="rounded-2xl border border-warning/50 bg-warning/50 dark:bg-warning/20 dark:border-warning/30 px-4 py-3 text-sm text-muted-foreground">
            To protect you from accidental double-debits, this request has been
            blocked. Please wait <strong>2 minutes</strong> before trying again, or
            check your transaction history to confirm the first payment went
            through.
          </div>

          <div className="flex gap-2 pt-1">
            <Button
              variant="outline"
              className="flex-1 rounded-xl h-12"
              onClick={onViewHistory}
              data-testid="button-view-history"
            >
              View History
            </Button>
            <Button
              className="flex-1 rounded-xl h-12"
              onClick={onClose}
              data-testid="button-close-duplicate-modal"
            >
              OK, Got It
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
