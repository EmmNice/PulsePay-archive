import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

/**
 * PulsePay badge — for labels and counts.
 *
 * For anything that represents the STATE of money or of an account
 * (successful / pending / processing / failed / refunded / reversed, card and
 * KYC states), use `<StatusBadge>` from `@/components/ds` instead. It owns the
 * status vocabulary so wording and colour cannot drift between screens.
 *
 * Fixed in the design-system pass: removed the undefined `hover-elevate`
 * class (badges are not interactive) and added the semantic tints so screens
 * stop hand-rolling `bg-green-100 text-green-700` combinations that ignore
 * dark mode.
 */
const badgeVariants = cva(
  "whitespace-nowrap inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-micro font-semibold [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "border-transparent bg-primary text-primary-foreground",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        destructive: "border-transparent bg-destructive text-destructive-foreground",
        outline: "border-[color:var(--badge-outline)] bg-transparent text-foreground",
        muted: "border-transparent bg-muted text-muted-foreground",

        /* Semantic tints — same palette as StatusBadge. */
        success: "border-transparent bg-success-surface text-success",
        warning: "border-transparent bg-warning-surface text-warning",
        info: "border-transparent bg-info-surface text-info",
        pending: "border-transparent bg-pending-surface text-pending",
        accent: "border-accent-border bg-primary-surface text-accent-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, badgeVariants }
