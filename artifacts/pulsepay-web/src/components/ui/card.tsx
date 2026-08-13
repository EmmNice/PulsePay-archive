import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

/**
 * PulsePay card.
 *
 * Fixed in the design-system pass:
 *  - `border-card-border` resolved to an undefined CSS variable, so cards fell
 *    back to the Tailwind preflight grey and did not adapt to dark mode.
 *    `--card-border` is now a real token in both themes.
 *  - Padding was 24px on every card regardless of density; the canonical card
 *    padding is now the `--space-card` token (20px).
 *  - `CardTitle` was `text-2xl` (24px bold) — heavier than most page titles.
 *    It now uses the `subheading` type role, with `heading` available via the
 *    `size` prop for feature cards.
 */
const cardVariants = cva(
  "text-card-foreground",
  {
    variants: {
      variant: {
        /** Default resting surface. */
        default: "bg-card border border-card-border rounded-lg shadow-e1",
        /** Raised above the page — menus, sticky summaries. */
        raised: "bg-raised border border-card-border rounded-lg shadow-e2",
        /** No shadow. For cards inside an already-elevated container. */
        flat: "bg-card border border-card-border rounded-lg",
        /** Quiet grouping with no border, e.g. settings sections. */
        subtle: "bg-muted/60 rounded-lg",
        /** Brand-tinted informational panel. */
        accent: "bg-primary-surface border border-accent-border rounded-lg",
      },
      /** Adds press/hover affordance for cards that navigate somewhere. */
      interactive: {
        true: "cursor-pointer transition-colors duration-150 hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
)

export interface CardProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof cardVariants> {}

const Card = React.forwardRef<HTMLDivElement, CardProps>(
  ({ className, variant, interactive, ...props }, ref) => (
    <div
      ref={ref}
      className={cn("shadcn-card", cardVariants({ variant, interactive }), className)}
      {...props}
    />
  ),
);
Card.displayName = "Card"

const CardHeader = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("flex flex-col gap-1 p-card", className)}
    {...props}
  />
));
CardHeader.displayName = "CardHeader"

const CardTitle = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & { size?: "subheading" | "heading" | "title" }
>(({ className, size = "subheading", ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      size === "title" ? "text-title" : size === "heading" ? "text-heading" : "text-subheading",
      className
    )}
    {...props}
  />
))
CardTitle.displayName = "CardTitle"

const CardDescription = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("text-label text-muted-foreground", className)}
    {...props}
  />
));
CardDescription.displayName = "CardDescription"

const CardContent = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn("p-card pt-0", className)} {...props} />
))
CardContent.displayName = "CardContent"

const CardFooter = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn("flex items-center gap-3 p-card pt-0", className)}
    {...props}
  />
))
CardFooter.displayName = "CardFooter"

export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardDescription,
  CardContent,
  cardVariants,
}
