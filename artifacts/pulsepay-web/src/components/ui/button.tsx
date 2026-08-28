import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

/**
 * PulsePay button.
 *
 * Fixed in the design-system pass:
 *  - The previous implementation relied on `hover-elevate` / `active-elevate-2`
 *    classes that were never defined anywhere in the stylesheet, so no button
 *    in the product had any hover or press feedback. Each variant now declares
 *    its own explicit rest / hover / active / disabled appearance.
 *  - Default height was 36px, below the 44px WCAG 2.5.5 touch minimum. The
 *    default and icon sizes are now 44px; `sm` and `icon-sm` remain available
 *    for genuinely dense surfaces such as table toolbars.
 *  - Disabled state used `opacity-50`, which pushed label contrast under 3:1.
 *    Filled variants now use the explicit disabled tokens instead.
 */
const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md",
    "font-semibold transition-colors duration-150",
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
    "disabled:pointer-events-none disabled:cursor-not-allowed",
    "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  ].join(" "),
  {
    variants: {
      variant: {
        /*
         * `bg-primary-fill`, not `bg-primary`.
         *
         * The brand coral is 3.56:1 against white — it fails WCAG AA for normal
         * text, and a primary CTA in a banking app is the last place that should
         * be tolerated. `--primary-fill` is one step deeper at 4.54:1 and reads
         * as the same colour to the eye.
         *
         * The brand hue is still what the customer sees on the mark, active nav,
         * links and focus rings. It just is not the surface sitting behind a 15px
         * white label. See the long note above --primary in index.css.
         */
        default: [
          "bg-primary-fill text-primary-foreground border border-primary-border shadow-e1",
          "hover:bg-primary-hover active:bg-primary-active",
          "disabled:bg-disabled-surface disabled:text-disabled-foreground disabled:border-transparent disabled:shadow-none",
        ].join(" "),
        destructive: [
          "bg-destructive text-destructive-foreground border border-destructive-border shadow-e1",
          "hover:brightness-[0.92] active:brightness-[0.85]",
          "disabled:bg-disabled-surface disabled:text-disabled-foreground disabled:border-transparent disabled:shadow-none",
        ].join(" "),
        success: [
          "bg-success text-success-foreground border border-transparent shadow-e1",
          "hover:brightness-[0.94] active:brightness-[0.88]",
          "disabled:bg-disabled-surface disabled:text-disabled-foreground disabled:shadow-none",
        ].join(" "),
        outline: [
          "border border-border-strong bg-transparent text-foreground",
          "hover:bg-muted active:bg-secondary",
          "disabled:text-disabled-foreground disabled:border-border",
        ].join(" "),
        secondary: [
          "bg-secondary text-secondary-foreground border border-secondary-border",
          "hover:brightness-[0.97] active:brightness-[0.94]",
          "disabled:bg-disabled-surface disabled:text-disabled-foreground",
        ].join(" "),
        ghost: [
          "border border-transparent bg-transparent text-foreground",
          "hover:bg-muted active:bg-secondary",
          "disabled:text-disabled-foreground",
        ].join(" "),
        link: [
          "border border-transparent bg-transparent text-primary underline-offset-4",
          "hover:underline active:opacity-80",
          "disabled:text-disabled-foreground",
        ].join(" "),
      },
      size: {
        // Min-heights rather than fixed heights so a button with an unusually
        // long label grows instead of clipping.
        default: "min-h-tap px-5 py-2 text-body-strong",
        sm: "min-h-9 rounded-md px-3.5 py-1.5 text-caption",
        xs: "min-h-8 rounded-sm px-2.5 py-1 text-micro",
        lg: "min-h-12 rounded-md px-7 py-3 text-subheading",
        icon: "h-tap w-tap p-0",
        "icon-sm": "h-9 w-9 p-0",
        "icon-xs": "h-8 w-8 rounded-sm p-0",
      },
      /** Full-width primary actions, the default on mobile payment flows. */
      block: {
        true: "w-full",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, block, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, block, className }))}
        ref={ref}
        {...props}
      />
    )
  },
)
Button.displayName = "Button"

export { Button, buttonVariants }
