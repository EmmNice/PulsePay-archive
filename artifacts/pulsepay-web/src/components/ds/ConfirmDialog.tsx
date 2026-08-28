import * as React from "react";
import { AlertTriangle } from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Money } from "./Money";
import { cn } from "@/lib/utils";

/**
 * The confirmation dialog for consequential actions.
 *
 * Replaces the native `window.confirm()` calls that were still in use — six of
 * them, including on the admin refund-approval path, which credits a real
 * customer wallet. A browser `confirm()` is the wrong control for that:
 *
 *   - it cannot show the amount in a way that stands out
 *   - it is styled by the OS, so it looks nothing like the product
 *   - the default button is focused, so a stray Enter keypress approves it
 *   - it blocks the main thread and cannot show a pending state
 *
 * This component keeps the amount visually prominent, defaults focus to Cancel,
 * and can hold a pending state while the mutation runs.
 */

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Plain-language explanation of what will happen. */
  description: React.ReactNode;
  /**
   * Amount at stake. When set it is rendered prominently, because "approve this
   * refund" and "approve this ₦250,000 refund" are different decisions.
   */
  amount?: number | string | null;
  amountLabel?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive or irreversible actions get the destructive treatment. */
  tone?: "default" | "destructive";
  /** Disables the buttons and shows progress while the action runs. */
  pending?: boolean;
  onConfirm: () => void;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  amount,
  amountLabel = "Amount",
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "default",
  pending = false,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <div className="flex items-start gap-3">
            {tone === "destructive" && (
              <span
                className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-destructive-surface text-destructive"
                aria-hidden="true"
              >
                <AlertTriangle className="h-4 w-4" />
              </span>
            )}
            <div className="min-w-0">
              <AlertDialogTitle className="text-subheading">{title}</AlertDialogTitle>
              <AlertDialogDescription className="mt-1 text-label">
                {description}
              </AlertDialogDescription>
            </div>
          </div>
        </AlertDialogHeader>

        {amount != null && amount !== "" && (
          <div className="rounded-md border border-border bg-muted/50 px-4 py-3">
            <p className="text-caption text-muted-foreground">{amountLabel}</p>
            <Money value={amount} size="heading" className="mt-0.5" />
          </div>
        )}

        <AlertDialogFooter>
          {/* Cancel is listed first and holds initial focus, so the safe path is
              the one a keyboard user reaches by default. */}
          <AlertDialogCancel disabled={pending}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              // Keep the dialog mounted so `pending` can render.
              e.preventDefault();
              onConfirm();
            }}
            disabled={pending}
            className={cn(
              tone === "destructive" &&
                "bg-destructive text-destructive-foreground hover:brightness-[0.92]",
            )}
          >
            {pending ? "Working…" : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
