/**
 * Button.
 *
 * DESIGN NOTES THAT ARE NOT COSMETIC
 *
 *   · A `loading` button stays the same width and keeps its label, with a spinner replacing
 *     nothing. A button that shrinks to a spinner makes the layout jump and loses the one
 *     piece of information the user needs — what they asked for.
 *   · `loading` implies `disabled` and sets `aria-busy`, so a double-click cannot submit a
 *     payment twice while the first request is in flight. The backend's idempotency layer is
 *     the real defence; this is the courtesy that stops the user needing it.
 *   · `destructive` is a distinct variant rather than a red `primary`, because "revoke this
 *     API key" and "create a payment" must never be one careless colour prop apart.
 *   · An icon-only button REQUIRES `aria-label` at the type level. An unlabelled icon button
 *     is invisible to a screen reader, and that is a compile error here rather than an audit
 *     finding later.
 */
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { variantClass } from "../lib/cx.js";
import { Spinner } from "./Spinner.js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive" | "link";
export type ButtonSize = "sm" | "md" | "lg";

interface ButtonBase extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  /** Shows a spinner, disables the button and marks it `aria-busy`. */
  readonly loading?: boolean;
  /** Stretches to the container — for a form's primary action on mobile. */
  readonly block?: boolean;
  readonly leadingIcon?: ReactNode;
  readonly trailingIcon?: ReactNode;
  readonly className?: string;
}

interface LabelledButton extends ButtonBase {
  readonly children: ReactNode;
  readonly iconOnly?: false;
}

/** An icon-only button must carry an accessible name. Enforced by the type, not a lint rule. */
interface IconOnlyButton extends ButtonBase {
  readonly iconOnly: true;
  readonly "aria-label": string;
  readonly children?: never;
}

export type ButtonProps = LabelledButton | IconOnlyButton;

export function Button(props: ButtonProps) {
  const {
    variant = "primary",
    size = "md",
    loading = false,
    block = false,
    leadingIcon,
    trailingIcon,
    iconOnly = false,
    className,
    children,
    disabled,
    type = "button",
    ...rest
  } = props as ButtonBase & { iconOnly?: boolean; children?: ReactNode };

  return (
    <button
      // `type` defaults to "button": an unspecified button inside a form submits it, which
      // is how a "show secret" toggle ends up creating a second API key.
      type={type}
      className={variantClass(
        "pp-btn",
        { variant, size, loading, block, "icon-only": iconOnly },
        className,
      )}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner size={size === "lg" ? "md" : "sm"} /> : leadingIcon}
      {iconOnly ? null : <span className="pp-btn__label">{children}</span>}
      {!loading && trailingIcon}
    </button>
  );
}
