import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * PulsePay input.
 *
 * Fixed in the design-system pass:
 *  - Height was 36px, below the 44px touch minimum, and uncomfortable for
 *    entering account numbers and amounts on a phone.
 *  - There was no error state at all. `aria-invalid` now drives a visible
 *    treatment, so validation is conveyed by more than colour alone when
 *    paired with the message text the field renders.
 *  - Font size stays at 16px on small screens: iOS Safari zooms the viewport
 *    when a focused input is under 16px, which was breaking the transfer and
 *    OTP flows on iPhone.
 */
const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(
          "flex min-h-tap w-full rounded-md border border-input bg-card px-3.5 py-2.5",
          "text-base text-foreground",
          "placeholder:text-muted-foreground",
          "transition-colors duration-150",
          "file:border-0 file:bg-transparent file:text-label file:font-semibold file:text-foreground",
          "hover:border-border-strong",
          "focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40",
          "aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive/30",
          "disabled:cursor-not-allowed disabled:bg-disabled-surface disabled:text-disabled-foreground disabled:border-border",
          "read-only:bg-muted read-only:text-muted-foreground",
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }
)
Input.displayName = "Input"

export { Input }
