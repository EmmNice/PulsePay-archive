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
      <DialogContent className="max-w-sm" data-testid="modal-duplicate-transaction">
        <DialogHeader>
          <div className="flex items-center gap-3 mb-1">
            <div className="rounded-full bg-destructive/10 p-2">
              <AlertTriangle className="h-5 w-5 text-destructive" />
            </div>
            <DialogTitle className="text-base">Duplicate Transaction Detected</DialogTitle>
          </div>
          <DialogDescription className="text-sm leading-relaxed">
            An <strong>identical transaction</strong> was detected within the last{" "}
            <strong>2 minutes</strong> — same amount, same recipient.
          </DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-muted-foreground">
          To protect you from accidental double-debits, this request has been
          blocked. Please wait <strong>2 minutes</strong> before trying again, or
          check your transaction history to confirm the first payment went
          through.
        </div>

        <div className="flex gap-2 pt-1">
          <Button
            variant="outline"
            className="flex-1"
            onClick={onViewHistory}
            data-testid="button-view-history"
          >
            View History
          </Button>
          <Button
            className="flex-1"
            onClick={onClose}
            data-testid="button-close-duplicate-modal"
          >
            OK, Got It
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
