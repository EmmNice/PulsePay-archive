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

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: React.ReactNode;
  amount?: number | string | null;
  amountLabel?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "destructive";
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
          {}
          <AlertDialogCancel disabled={pending}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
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
