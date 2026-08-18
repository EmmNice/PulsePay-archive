/**
 * Form fields.
 *
 * THE ACCESSIBILITY CONTRACT, ENFORCED STRUCTURALLY
 *
 *   `Field` owns the id. It generates one with `useId`, wires `<label for>`, and points
 *   `aria-describedby` at the hint and `aria-errormessage` at the error — so a correctly
 *   labelled, correctly described input is the DEFAULT rather than something each form
 *   remembers. A placeholder is never a label: placeholders vanish on focus, so the user
 *   loses the field's name exactly when they are filling it in.
 *
 *   An invalid field sets `aria-invalid` and its message has `role="alert"`, so a screen
 *   reader hears the problem rather than a silent red border.
 *
 * A required field is marked in TEXT ("required"), not only with a red asterisk, because an
 * asterisk is a colour-and-glyph convention that assistive technology does not explain.
 */
import { type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, useId } from "react";
import { variantClass } from "../lib/cx.js";

interface FieldShellProps {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: string | null;
  readonly required?: boolean;
  /** Right-aligned slot beside the label — "Forgot password?". */
  readonly labelAction?: ReactNode;
  readonly className?: string;
  readonly children: (ids: {
    readonly id: string;
    readonly describedBy: string | undefined;
    readonly invalid: boolean;
  }) => ReactNode;
}

export function Field({
  label,
  hint,
  error,
  required = false,
  labelAction,
  className,
  children,
}: FieldShellProps) {
  const base = useId();
  const id = `${base}-input`;
  const hintId = `${base}-hint`;
  const errorId = `${base}-error`;
  const invalid = Boolean(error);
  // Both are referenced when both exist; a browser reads a space-separated list in order.
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;

  return (
    <div className={variantClass("pp-field", { invalid }, className)}>
      <div className="pp-field__label-row">
        <label className="pp-field__label" htmlFor={id}>
          {label}
          {required ? <span className="pp-field__required"> (required)</span> : null}
        </label>
        {labelAction ? <span className="pp-field__label-action">{labelAction}</span> : null}
      </div>
      {children({ id, describedBy, invalid })}
      {hint ? (
        <p className="pp-field__hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="pp-field__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface TextFieldProps
  // `prefix` is omitted because HTML has its own (RDFa) `prefix` attribute typed as `string`,
  // and ours is a ReactNode. Keeping the readable prop name and dropping the native one is
  // the right trade: nothing in this product uses the RDFa attribute.
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "className" | "required" | "prefix"> {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: string | null;
  readonly required?: boolean;
  /** A leading glyph inside the control — a currency symbol, a search icon. */
  readonly prefix?: ReactNode;
  readonly labelAction?: ReactNode;
  readonly className?: string;
}

export function TextField({
  label,
  hint,
  error,
  required,
  prefix,
  labelAction,
  className,
  ...input
}: TextFieldProps) {
  return (
    <Field
      label={label}
      hint={hint}
      error={error}
      required={required}
      labelAction={labelAction}
      className={className}
    >
      {({ id, describedBy, invalid }) => (
        <div className={variantClass("pp-input-shell", { "has-prefix": Boolean(prefix), invalid })}>
          {prefix ? (
            <span className="pp-input-shell__prefix" aria-hidden="true">
              {prefix}
            </span>
          ) : null}
          <input
            id={id}
            className="pp-input"
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            // `aria-errormessage` is the specific pointer to the message; `describedby` also
            // includes it so browsers without errormessage support still announce it.
            aria-errormessage={invalid ? describedBy : undefined}
            required={required}
            {...input}
          />
        </div>
      )}
    </Field>
  );
}

export interface SelectFieldProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "id" | "className" | "required"> {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: string | null;
  readonly required?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

export function SelectField({
  label,
  hint,
  error,
  required,
  className,
  children,
  ...select
}: SelectFieldProps) {
  return (
    <Field label={label} hint={hint} error={error} required={required} className={className}>
      {({ id, describedBy, invalid }) => (
        <div className="pp-select-shell">
          <select
            id={id}
            className="pp-select"
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            required={required}
            {...select}
          >
            {children}
          </select>
        </div>
      )}
    </Field>
  );
}

/** A row of form actions — primary right on desktop, full-width stacked on mobile. */
export function FormActions({ children }: { readonly children: ReactNode }) {
  return <div className="pp-form-actions">{children}</div>;
}
