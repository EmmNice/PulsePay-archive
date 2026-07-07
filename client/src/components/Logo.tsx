import { Link } from "wouter";
import { useAuth } from "@/hooks/use-auth";

// Clean SVG lightning bolt — no external image dependency, no broken rendering
function PulsePayIcon({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect width="36" height="36" rx="10" fill="hsl(var(--primary))" />
      <path
        d="M21 5L10 20H18L15 31L26 16H18L21 5Z"
        fill="white"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Logo({ className = "" }: { className?: string }) {
  const { isAuthenticated } = useAuth();
  const dest = isAuthenticated ? "/dashboard" : "/";

  return (
    <Link href={dest}>
      <div className={`flex items-center gap-2.5 cursor-pointer group ${className}`}>
        <div className="transition-transform group-hover:scale-105 shrink-0">
          <PulsePayIcon size={36} />
        </div>
        <span className="text-xl font-bold text-foreground tracking-tight">
          Pulse<span className="text-primary">Pay</span>
        </span>
      </div>
    </Link>
  );
}
