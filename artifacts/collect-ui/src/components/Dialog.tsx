/**
 * Dialog, and the confirmation built on it.
 *
 * BUILT ON THE NATIVE `<dialog>` ELEMENT, deliberately. `showModal()` gives focus trapping,
 * Escape-to-close, the top layer and an inert background from the platform — all the things a
 * hand-rolled modal gets subtly wrong. What remains is to close the browser's own gap: a
 * native dialog does not restore focus to the trigger on close in every engine, so that is
 * done explicitly.
 *
 * `ConfirmDialog` exists because this product has irreversible actions — revoking an API key,
 * deactivating a webhook endpoint. A destructive confirmation:
 *   · names the specific thing in the body, never "are you sure?";
 *   · puts the destructive verb on the button ("Revoke key", not "OK");
 *   · does NOT autofocus the destructive button, so a stray Enter cannot destroy something.
 */
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import { X } from "lucide-react";
import { Button } from "./Button.js";
import { variantClass } from "../lib/cx.js";

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: ReactNode;
  readonly footer?: ReactNode;
  readonly size?: "sm" | "md" | "lg";
  readonly children?: ReactNode;
}

export function Dialog({
  open,
  onClose,
  title,
  description,
  footer,
  size = "sm",
  children,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  // Remembered so focus can be returned exactly where it came from.
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    if (open && !element.open) {
      opener.current = document.activeElement;
      element.showModal();
    } else if (!open && element.open) {
      element.close();
    }
  }, [open]);

  useEffect(() => {
    if (open) return;
    // Restore focus to the trigger on close. Losing focus to <body> strands a keyboard user
    // at the top of the document with no idea where they were.
    const previous = opener.current;
    if (previous instanceof HTMLElement) previous.focus();
  }, [open]);

  // The native `cancel` event fires for Escape; routing it through onClose keeps React state
  // and the element's own open state from diverging.
  const handleCancel = useCallback(
    (event: React.SyntheticEvent<HTMLDialogElement>) => {
      event.preventDefault();
      onClose();
    },
    [onClose],
  );

  return (
    <dialog
      ref={ref}
      className={variantClass("pp-dialog", { size })}
      onCancel={handleCancel}
      onClose={() => {
        if (open) onClose();
      }}
      // Clicking the backdrop closes. The check is that the click landed on the dialog element
      // itself (the backdrop is part of it) rather than on any of its children.
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
      aria-labelledby="pp-dialog-title"
    >
      <div className="pp-dialog__panel">
        <header className="pp-dialog__header">
          <h2 className="pp-dialog__title" id="pp-dialog-title">
            {title}
          </h2>
          <Button
            iconOnly
            variant="ghost"
            size="sm"
            aria-label="Close dialog"
            onClick={onClose}
            leadingIcon={<X size={16} />}
          />
        </header>
        {description ? <p className="pp-dialog__description">{description}</p> : null}
        {children ? <div className="pp-dialog__body">{children}</div> : null}
        {footer ? <footer className="pp-dialog__footer">{footer}</footer> : null}
      </div>
    </dialog>
  );
}

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly title: string;
  /** Name the specific thing. "Revoke the key ending 7F2A" beats "Are you sure?". */
  readonly body: ReactNode;
  /** The verb, on the button. Never "OK". */
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly busy?: boolean;
}

export function ConfirmDialog({
  open,
  onCancel,
  onConfirm,
  title,
  body,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = false,
  busy = false,
}: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? "destructive" : "primary"}
            onClick={onConfirm}
            loading={busy}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="pp-confirm__body">{body}</div>
    </Dialog>
  );
}
