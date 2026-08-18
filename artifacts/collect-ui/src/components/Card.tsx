/**
 * Card — the standard content container.
 *
 * A card's heading is a real `<h2>`/`<h3>` rather than a styled div, because the heading
 * outline is how a screen-reader user navigates a dashboard. The level is a prop so a page
 * can keep its outline correct (`h1` page title → `h2` card) instead of every card hardcoding
 * one level and producing a nonsensical structure.
 */
import type { ReactNode } from "react";
import { variantClass } from "../lib/cx.js";

export interface CardProps {
  readonly title?: ReactNode;
  /** Sits under the title. For the one sentence that explains what the card is. */
  readonly description?: ReactNode;
  /** Top-right slot — a filter, a "New" button. */
  readonly actions?: ReactNode;
  readonly footer?: ReactNode;
  readonly headingLevel?: 2 | 3 | 4;
  /** `flush` removes body padding, for a table that should meet the card's edges. */
  readonly pad?: "default" | "flush" | "tight";
  readonly children: ReactNode;
  readonly className?: string;
}

export function Card({
  title,
  description,
  actions,
  footer,
  headingLevel = 2,
  pad = "default",
  children,
  className,
}: CardProps) {
  const Heading = `h${headingLevel}` as "h2" | "h3" | "h4";
  return (
    <section className={variantClass("pp-card", { pad }, className)}>
      {title || actions || description ? (
        <header className="pp-card__header">
          <div className="pp-card__heading">
            {title ? <Heading className="pp-card__title">{title}</Heading> : null}
            {description ? <p className="pp-card__description">{description}</p> : null}
          </div>
          {actions ? <div className="pp-card__actions">{actions}</div> : null}
        </header>
      ) : null}
      <div className="pp-card__body">{children}</div>
      {footer ? <footer className="pp-card__footer">{footer}</footer> : null}
    </section>
  );
}

/**
 * A single figure with a label — the balance, a count.
 *
 * There is deliberately no `trend` or `change` prop. A trend needs a comparison the API does
 * not return, and inventing one ("+12% this month") from a single value is exactly the
 * fabricated statistic this product refuses to render.
 */
export function StatCard({
  label,
  value,
  hint,
  icon,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly hint?: ReactNode;
  readonly icon?: ReactNode;
}) {
  return (
    <div className="pp-stat">
      {icon ? <span className="pp-stat__icon" aria-hidden="true">{icon}</span> : null}
      <div className="pp-stat__content">
        <span className="pp-stat__label">{label}</span>
        <span className="pp-stat__value">{value}</span>
        {hint ? <span className="pp-stat__hint">{hint}</span> : null}
      </div>
    </div>
  );
}
