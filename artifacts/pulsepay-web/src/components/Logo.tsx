import { Link } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { PulsePayMark } from "@/components/brand/PulsePayMark";

/**
 * Header/auth lock-up.
 *
 * The mark itself now comes from components/brand/PulsePayMark — this file used
 * to hand-draw a rounded-square with two right-pointing chevrons, which was not
 * the PulsePay symbol. Never redraw the mark here again.
 */
export function Logo({ className = "" }: { className?: string }) {
  const { isAuthenticated } = useAuth();
  const dest = isAuthenticated ? "/dashboard" : "/";

  return (
    <Link href={dest}>
      <div className={`flex items-center gap-2.5 cursor-pointer group ${className}`}>
        <div className="transition-transform group-hover:scale-105 shrink-0">
          <PulsePayMark size={36} variant="colour" title="PulsePay" />
        </div>
        <span className="text-xl font-bold text-foreground tracking-tight">
          Pulse<span className="text-primary">Pay</span>
        </span>
      </div>
    </Link>
  );
}
